/**
 * An image already on this host is trusted without the registry only when
 * NanoClaw fetched it with no credentials. One an operator pulled with their
 * own login (a private image) must not become usable by an agent.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-local-images-'));
const D_PRIVATE = `sha256:${'7'.repeat(64)}`;
const D_PUBLIC = `sha256:${'8'.repeat(64)}`;

// The Docker CLI stood in: what is here (ref → digest it was pulled by), and what a registry gives anonymously.
const fake = vi.hoisted(() => ({
  here: new Map<string, string>(),
  anonymous: new Map<string, string>(),
  calls: [] as string[][],
}));
vi.mock('../../config.js', async (orig) => ({
  ...(await orig<typeof import('../../config.js')>()),
  DATA_DIR: DATA,
}));
vi.mock('child_process', async (orig) => ({
  ...(await orig<typeof import('child_process')>()),
  execFile: (_cmd: string, args: string[], _opts: unknown, cb: (err: unknown, out?: unknown) => void) => {
    fake.calls.push(args);
    const ok = (stdout: string) => cb(null, { stdout, stderr: '' });
    const fail = (why: string) => cb(Object.assign(new Error(why), { stderr: why }));
    const base = (ref: string) => ref.split('@')[0]!;
    if (args[0] === 'image' && args[1] === 'inspect') {
      const ref = args.find((a) => !a.startsWith('-') && a !== 'image' && a !== 'inspect' && !a.startsWith('{{'))!;
      const d = fake.here.get(base(ref));
      if (!d || (ref.includes('@') && !ref.endsWith(d))) return fail('No such image');
      return args.includes('{{json .RepoDigests}}')
        ? ok(JSON.stringify([`${base(ref).split(':')[0]}@${d}`]))
        : ok('id');
    }
    if (args[0] === 'pull') {
      const ref = args.at(-1)!;
      const d = fake.anonymous.get(base(ref));
      if (!d) return fail('pull access denied, repository does not exist or may require authorization');
      fake.here.set(base(ref), d);
      return ok('');
    }
    if (args[0] === 'buildx' && args[1] === 'imagetools') {
      const d = fake.anonymous.get(args[3]!);
      return d ? ok(JSON.stringify(d)) : fail('401 Unauthorized');
    }
    return ok('');
  },
}));

const { __resetAnonymousForTest, pullHere, resolveLocalFirst } = await import('./docker.js');

beforeEach(() => {
  fake.here.clear();
  fake.anonymous.clear();
  fake.calls = [];
  fs.rmSync(path.join(DATA, 'workload-anonymous-images.json'), { force: true });
  __resetAnonymousForTest();
});
afterAll(() => fs.rmSync(DATA, { recursive: true, force: true }));

describe('images already on this host', () => {
  it('an image an operator pulled with a login is not resolved, nor run, from the copy here', async () => {
    fake.here.set('acme/private:1', D_PRIVATE);
    await expect(resolveLocalFirst('acme/private:1')).rejects.toThrow(/only public images/);
    await expect(pullHere(`acme/private:1@${D_PRIVATE}`)).rejects.toThrow(/authorization/);
  });

  it('a public image is asked of the registry once, then trusted from the copy here', async () => {
    fake.anonymous.set('nginx:1.27', D_PUBLIC);
    expect(await resolveLocalFirst('nginx:1.27')).toBe(D_PUBLIC);
    await pullHere(`nginx:1.27@${D_PUBLIC}`);
    fake.calls = [];
    // Even if the registry is unreachable now: NanoClaw fetched this one itself, anonymously.
    fake.anonymous.clear();
    expect(await resolveLocalFirst('nginx:1.27')).toBe(D_PUBLIC);
    await pullHere(`nginx:1.27@${D_PUBLIC}`);
    expect(fake.calls.some((a) => a[0] === 'pull' || a[1] === 'imagetools')).toBe(false);
    // Remembered across a restart.
    __resetAnonymousForTest();
    expect(await resolveLocalFirst('nginx:1.27')).toBe(D_PUBLIC);
  });

  it('a public image someone else pulled here is confirmed anonymously once', async () => {
    fake.here.set('redis:7', D_PUBLIC);
    fake.anonymous.set('redis:7', D_PUBLIC);
    expect(await resolveLocalFirst('redis:7')).toBe(D_PUBLIC);
    expect(fake.calls.some((a) => a[1] === 'imagetools')).toBe(true);
  });
});
