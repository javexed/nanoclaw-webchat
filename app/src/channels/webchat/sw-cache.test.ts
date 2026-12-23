/**
 * Tests for computeSwCacheVersion — the derived service-worker cache name. The version must be
 * deterministic, change when any served asset changes, and be insensitive to
 * sw.js itself (whose content embeds the version, which would otherwise be
 * circular).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { computeSwCacheVersion } from './server.js';

let dir: string;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swcache-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<html></html>');
  fs.writeFileSync(path.join(dir, 'app.js'), 'console.log(1);');
  fs.writeFileSync(path.join(dir, 'style.css'), 'body{}');
  fs.writeFileSync(path.join(dir, 'sw.js'), "const CACHE = '__CACHE_VERSION__';");
});

afterEach(async () => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('computeSwCacheVersion', () => {
  it('produces a stable nanoclaw-chat- prefixed name', async () => {
    const v = computeSwCacheVersion(dir);
    expect(v).toMatch(/^nanoclaw-chat-[0-9a-f]{12}$/);
  });

  it('is deterministic for identical assets', async () => {
    expect(computeSwCacheVersion(dir)).toBe(computeSwCacheVersion(dir));
  });

  it('changes when an asset changes', async () => {
    const before = computeSwCacheVersion(dir);
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log(2);');
    expect(computeSwCacheVersion(dir)).not.toBe(before);
  });

  it('changes when an asset is added', async () => {
    const before = computeSwCacheVersion(dir);
    fs.writeFileSync(path.join(dir, 'logo.svg'), '<svg/>');
    expect(computeSwCacheVersion(dir)).not.toBe(before);
  });

  it('changes with a setting that changes the page policy, and back', async () => {
    const before = computeSwCacheVersion(dir);
    const seen = new Set([before]);
    for (const key of ['WEBCHAT_APP_PATHS', 'WEBCHAT_INTERNET_PROBE']) {
      vi.stubEnv(key, '1');
      seen.add(computeSwCacheVersion(dir));
    }
    expect(seen.size).toBe(3);
    vi.unstubAllEnvs();
    expect(computeSwCacheVersion(dir)).toBe(before);
  });

  it('ignores sw.js content (avoids the self-referential hash)', async () => {
    const before = computeSwCacheVersion(dir);
    fs.writeFileSync(path.join(dir, 'sw.js'), "const CACHE = 'nanoclaw-chat-something-else';");
    expect(computeSwCacheVersion(dir)).toBe(before);
  });

  it('returns a stable fallback when the directory is unreadable', async () => {
    expect(computeSwCacheVersion(path.join(dir, 'does-not-exist'))).toBe('nanoclaw-chat-dev');
  });
});

describe('computeSwAssetHashes', () => {
  it('hashes every served file but sw.js, by path, as sw.js checks them', async () => {
    const { createHash } = await import('crypto');
    const { computeSwAssetHashes } = await import('./server.js');
    const h = computeSwAssetHashes(dir);
    expect(Object.keys(h).sort()).toEqual(['/app.js', '/index.html', '/style.css']);
    expect(h['/app.js']).toBe(createHash('sha256').update('console.log(1);').digest('base64'));
    expect(computeSwAssetHashes(path.join(dir, 'nope'))).toEqual({});
  });
});
