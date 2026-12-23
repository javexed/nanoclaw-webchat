import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterAll, describe, expect, it, vi } from 'vitest';

// Docker stood in: each call goes to `docker.on` (the test's), which may act on the file system meanwhile.
const docker = vi.hoisted(() => ({
  on: null as null | ((args: string[]) => { stdout?: string; fail?: string }),
}));
vi.mock('child_process', async (orig) => ({
  ...(await orig<typeof import('child_process')>()),
  execFile: (_cmd: string, args: string[], _opts: unknown, cb: (err: unknown, out?: unknown) => void) => {
    const r = docker.on?.(args) ?? {};
    if (r.fail) cb(Object.assign(new Error(r.fail), { stderr: r.fail }));
    else cb(null, { stdout: r.stdout ?? '', stderr: '' });
  },
}));

const { buildImage, builderCacheVolume, builderName, changedImages, cleanManifest } = await import('./builder.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-builder-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const blob = (c: string): string => `blobs/sha256/${c.repeat(64)}`;

describe('the image a build hands back', () => {
  it('keeps exactly one image, tagged only with the name NanoClaw chose', () => {
    const text = JSON.stringify([
      {
        Config: blob('a'),
        RepoTags: ['nanoclaw-agent:latest', 'alpine:3.22'],
        Layers: [blob('b'), blob('c'), blob('b')],
      },
    ]);
    const { manifest, members } = cleanManifest(text, 'nc-x-notes-api:built');
    expect(JSON.parse(manifest)).toEqual([
      { Config: blob('a'), RepoTags: ['nc-x-notes-api:built'], Layers: [blob('b'), blob('c'), blob('b')] },
    ]);
    expect(members).toEqual([blob('a'), blob('b'), blob('c')]);
  });

  it.each([
    [
      'two images',
      JSON.stringify([
        { Config: blob('a'), Layers: [] },
        { Config: blob('b'), Layers: [] },
      ]),
    ],
    ['no image', '[]'],
    ['a path outside the blobs', JSON.stringify([{ Config: '../../etc/passwd', Layers: [] }])],
    ['a layer elsewhere', JSON.stringify([{ Config: blob('a'), Layers: ['/abs/layer.tar'] }])],
    ['a layer that is not a string', JSON.stringify([{ Config: blob('a'), Layers: [{}] }])],
    ['not JSON', '{'],
  ])('refuses %s', (_what, text) => {
    expect(() => cleanManifest(text, 'x:built')).toThrow();
  });

  it('notices any protected image whose id changed or that disappeared', () => {
    const before = new Map([
      ['nanoclaw-agent-v2-x:latest', 'sha256:1'],
      ['alpine:3.22@sha256:aa', 'sha256:2'],
    ]);
    expect(changedImages(before, new Map(before))).toEqual([]);
    expect(changedImages(before, new Map([['nanoclaw-agent-v2-x:latest', 'sha256:9']]))).toEqual([
      'nanoclaw-agent-v2-x:latest',
      'alpine:3.22@sha256:aa',
    ]);
  });

  it('names builders from a hash of the whole agent id', () => {
    expect(builderName('ag-1111-abcdefgh')).not.toBe(builderName('ag-2222-abcdefgh'));
    expect(builderName('ag-1')).toMatch(/^ncb-[a-z0-9]+-[a-f0-9]{12}$/);
    expect(builderCacheVolume('ag-1')).toBe(`${builderName('ag-1')}-cache`);
  });
});

describe('the Dockerfile a build reads', () => {
  it("is the checked text, pinned in NanoClaw's own folder: nothing is written into the context", async () => {
    // The agent's folder, NanoClaw's copy of the context (cp -a keeps a link to the agent's folder),
    // and a host file the agent wants overwritten.
    const ws = path.join(tmp, 'ws');
    const copy = path.join(tmp, 'copy');
    const victim = path.join(tmp, 'victim');
    const work = path.join(tmp, 'work');
    for (const d of [path.join(ws, 'real'), copy, victim]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(victim, 'Dockerfile'), 'original\n');
    const text = 'FROM alpine:3\nRUN echo hi\n';
    fs.writeFileSync(path.join(ws, 'real', 'Dockerfile'), text);
    fs.symlinkSync(path.join(ws, 'real'), path.join(copy, 'sub'));
    let file = '';
    docker.on = (args) => {
      if (args[0] === 'buildx' && args[1] === 'du') {
        // While the builder's cache is read, the agent swaps its own folder for a link to the host's.
        fs.renameSync(path.join(ws, 'real'), path.join(ws, 'real.bak'));
        fs.symlinkSync(victim, path.join(ws, 'real'));
        return { stdout: `Description: pulled from docker.io/library/alpine:3@sha256:${'a'.repeat(64)}\n` };
      }
      if (args[0] === 'buildx' && args[1] === 'build') {
        file = args[args.indexOf('--file') + 1]!;
        return { fail: 'stop here' };
      }
      return {};
    };
    await expect(
      buildImage(
        { name: 'ncb-test-builder', proxy: 'http://p:p@192.0.2.1:1', agentGroupId: 'ag' },
        { context: copy, dockerfile: 'sub/Dockerfile', dockerfileText: text },
        'nc-x:built',
        work,
      ),
    ).rejects.toThrow(/stop here/);
    expect(fs.readFileSync(path.join(victim, 'Dockerfile'), 'utf8')).toBe('original\n');
    expect(file.startsWith(work + path.sep)).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe(`FROM alpine:3@sha256:${'a'.repeat(64)}\nRUN echo hi\n`);
    docker.on = null;
  });
});
