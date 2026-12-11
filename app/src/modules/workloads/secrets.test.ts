/**
 * Workload secrets on disk: one 0600 file per workload outside the workspace,
 * names checked, and values masked in the encodings programs print them in.
 */
import fs from 'fs';
import path from 'path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const tmp = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require('fs') as typeof import('fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('os') as typeof import('os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('path') as typeof import('path');
  return mkdtempSync(join(tmpdir(), 'nc-wl-secrets-'));
});
vi.mock('../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  DATA_DIR: tmp,
}));

const s = await import('./secrets.js');

beforeEach(() => s.deleteAllSecrets('w1'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('workload secrets', () => {
  it('live in a 0600 file under DATA_DIR, and go per service', () => {
    s.setSecret('w1', 'API_KEY', 'value-1234', ['api']);
    s.setSecret('w1', 'SHARED', 'value-5678');
    const file = path.join(tmp, 'workload-secrets', 'w1.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(s.secretEnvFor('w1', 'api')).toEqual({ API_KEY: 'value-1234', SHARED: 'value-5678' });
    expect(s.secretEnvFor('w1', 'db')).toEqual({ SHARED: 'value-5678' });
    expect(s.secretNames('w1')).toEqual([
      { name: 'API_KEY', services: ['api'] },
      { name: 'SHARED', services: 'all' },
    ]);
    s.deleteAllSecrets('w1');
    expect(fs.existsSync(file)).toBe(false);
    expect(s.hasSecrets('w1')).toBe(false);
  });

  it('refuse bad names, plumbing variables and multi-line values', () => {
    expect(() => s.setSecret('w1', 'lower', 'v')).toThrow(/UPPER_SNAKE_CASE/);
    expect(() => s.setSecret('w1', 'HTTPS_PROXY', 'v')).toThrow(/reserved/);
    expect(() => s.setSecret('w1', 'LD_PRELOAD', 'v')).toThrow(/reserved/);
    expect(() => s.setSecret('w1', 'OK_NAME', 'a\nb')).toThrow(/single line/);
    expect(() => s.setSecret('../x', 'OK_NAME', 'v')).toThrow(/bad workload id/);
  });

  it('mask a value plainly and as base64, hex and URL-encoded', () => {
    const v = 'sk-live/abc+123';
    const b = Buffer.from(v);
    const text = [v, b.toString('base64'), b.toString('base64url'), b.toString('hex'), encodeURIComponent(v)].join(' ');
    expect(s.maskSecrets(text, [v])).toBe('*** *** *** *** ***');
  });
});
