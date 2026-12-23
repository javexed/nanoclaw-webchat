/**
 * An agent can plant a link anywhere in a tree its container writes. These
 * helpers are how the host reads and writes such a tree without following one
 * to a host file.
 */
import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isPlainFile, mkdirNoFollow, readNoFollow, removeNoFollow, writeNoFollow } from './no-follow-fs.js';

let tmp: string;
let root: string;
let host: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'no-follow-'));
  root = path.join(tmp, 'group');
  host = path.join(tmp, 'host');
  fs.mkdirSync(root);
  fs.mkdirSync(host);
  fs.writeFileSync(path.join(host, '.env'), 'WEBCHAT_TOKEN=secret\n');
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const hostEnv = () => fs.readFileSync(path.join(host, '.env'), 'utf-8');

describe('writeNoFollow', () => {
  it('replaces a planted link instead of writing through it', () => {
    fs.symlinkSync(path.join(host, '.env'), path.join(root, 'note.md'));
    writeNoFollow(root, 'note.md', 'agent-visible note');
    expect(hostEnv()).toBe('WEBCHAT_TOKEN=secret\n');
    expect(fs.lstatSync(path.join(root, 'note.md')).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(root, 'note.md'), 'utf-8')).toBe('agent-visible note');
  });

  it('replaces a dangling link without creating its target', () => {
    fs.symlinkSync(path.join(host, 'authorized_keys'), path.join(root, 'key'));
    writeNoFollow(root, 'key', 'ssh-ed25519 AAAA', 0o600);
    expect(fs.existsSync(path.join(host, 'authorized_keys'))).toBe(false);
    expect(fs.statSync(path.join(root, 'key')).mode & 0o777).toBe(0o600);
  });

  it('refuses a linked parent directory', () => {
    fs.symlinkSync(host, path.join(root, 'memory'));
    expect(() => writeNoFollow(root, 'memory/.env', 'x')).toThrow(/link|plain directory/);
    expect(hostEnv()).toBe('WEBCHAT_TOKEN=secret\n');
  });

  it('keeps the mode of the file it replaces', () => {
    fs.writeFileSync(path.join(root, 'index.md'), 'old');
    fs.chmodSync(path.join(root, 'index.md'), 0o664);
    writeNoFollow(root, 'index.md', 'new');
    expect(fs.statSync(path.join(root, 'index.md')).mode & 0o777).toBe(0o664);
  });

  it('creates missing parents as plain directories', () => {
    writeNoFollow(root, 'memory/system/credential-access.md', 'note');
    expect(fs.readFileSync(path.join(root, 'memory/system/credential-access.md'), 'utf-8')).toBe('note');
  });

  it('refuses a path that leaves its root', () => {
    expect(() => writeNoFollow(root, '../host/.env', 'x')).toThrow(/leaves its root/);
  });
});

describe('readNoFollow', () => {
  it('refuses to read through a link', () => {
    fs.symlinkSync(path.join(host, '.env'), path.join(root, 'deploy_key_x.pub'));
    expect(() => readNoFollow(root, 'deploy_key_x.pub')).toThrow();
  });

  it('reads a plain file, and returns null for a missing one', () => {
    fs.writeFileSync(path.join(root, 'a.md'), 'hi');
    expect(readNoFollow(root, 'a.md')).toBe('hi');
    expect(readNoFollow(root, 'b.md')).toBeNull();
  });
});

/**
 * Another process swaps `dir` between a plain directory and a link to the
 * host folder, as fast as it can, until `stop()`. Rename-based, as an agent
 * would do it from its container.
 */
export function swapDirForLink(dir: string, to: string): { stop: () => Promise<void> } {
  const script = `
    const fs = require('fs'); const [dir, to] = process.argv.slice(1);
    const end = Date.now() + 20000;
    while (Date.now() < end) {
      try { fs.renameSync(dir, dir + '.real'); fs.symlinkSync(to, dir); } catch {}
      try { fs.unlinkSync(dir); fs.renameSync(dir + '.real', dir); } catch {}
    }`;
  const child = spawn(process.execPath, ['-e', script, dir, to], { stdio: 'ignore' });
  return {
    stop: () =>
      new Promise((resolve) => {
        child.once('exit', () => resolve());
        child.kill('SIGKILL');
      }),
  };
}

describe('reads race-free against a parent swapped for a link', () => {
  it('never reads the host file while a parent flips between a folder and a link', async () => {
    fs.mkdirSync(path.join(root, 'sub'));
    fs.writeFileSync(path.join(root, 'sub', '.env'), 'mine\n');
    const swap = swapDirForLink(path.join(root, 'sub'), host);
    const seen = new Set<string>();
    try {
      const end = Date.now() + 1500;
      while (Date.now() < end) {
        let got: string;
        try {
          got = readNoFollow(root, 'sub/.env') ?? 'missing';
        } catch {
          got = 'refused';
        }
        seen.add(got);
        expect(got).not.toContain('secret');
        isPlainFile(root, 'sub/.env');
      }
    } finally {
      await swap.stop();
    }
    expect(seen.has('refused')).toBe(true);
  });

  it('refuses a linked parent, and reads nothing from a FIFO without hanging', () => {
    fs.symlinkSync(host, path.join(root, 'sub'));
    expect(() => readNoFollow(root, 'sub/.env')).toThrow(/link/);
    expect(isPlainFile(root, 'sub/.env')).toBe(false);
    execFileSync('mkfifo', [path.join(root, 'pipe')]);
    expect(() => readNoFollow(root, 'pipe')).toThrow(/regular file/);
  });
});

describe('mkdirNoFollow / removeNoFollow', () => {
  it('will not mkdir through a linked directory', () => {
    fs.symlinkSync(host, path.join(root, '.history'));
    expect(() => mkdirNoFollow(root, '.history/skill')).toThrow(/plain directory/);
    expect(fs.existsSync(path.join(host, 'skill'))).toBe(false);
  });

  it('removes a link itself, and refuses to remove through a linked parent', () => {
    fs.symlinkSync(path.join(host, '.env'), path.join(root, 'x'));
    removeNoFollow(root, 'x');
    expect(fs.existsSync(path.join(root, 'x'))).toBe(false);
    expect(hostEnv()).toBe('WEBCHAT_TOKEN=secret\n');

    fs.symlinkSync(host, path.join(root, 'memory'));
    expect(() => removeNoFollow(root, 'memory/.env')).toThrow();
    expect(hostEnv()).toBe('WEBCHAT_TOKEN=secret\n');
  });
});
