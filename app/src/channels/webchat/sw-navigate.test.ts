/**
 * The service worker's page loads (public/webchat/sw.js navigate()): the
 * server is asked first, so a sign-in front door's redirect reaches the
 * browser — served from cache, an expired session only ever came back with a
 * hard refresh. Run in a sandbox with fetch and the cache stubbed.
 */
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { describe, expect, it } from 'vitest';

const RAW = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'public', 'webchat', 'sw.js'), 'utf8');
const SHELL = '<!doctype html><title>NanoClaw</title>';
const sha = (s: string) => createHash('sha256').update(s).digest('base64');
/** As the server serves it (server.ts computeSwAssetHashes). */
const SW = RAW.replace(
  '/*__ASSET_HASHES__*/ {}',
  JSON.stringify({ '/index.html': sha(SHELL), '/vue.runtime.min.js': sha('vue') }),
);
const cached = (body: string, from = 'cache') => {
  const r = {
    type: 'basic',
    status: 200,
    from,
    clone: () => r,
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  };
  return r;
};
const shell = cached(SHELL);

/** Load sw.js with `fetch` answering as given; returns a page load's response for `url`. */
function load(fetchAnswer: () => Promise<unknown>, store: Record<string, unknown> = { '/': shell }, src = SW) {
  const deleted: string[] = [];
  const handlers: Record<string, (e: unknown) => void> = {};
  const sandbox = {
    self: {
      addEventListener: (name: string, fn: (e: unknown) => void) => (handlers[name] = fn),
      registration: { scope: 'https://chat.example/' },
      clients: {},
      skipWaiting: () => {},
    },
    caches: {
      match: async (key: unknown) =>
        store[typeof key === 'string' ? key : new URL((key as { url: string }).url).pathname],
      open: async () => ({ put: () => {}, delete: async (k: string) => deleted.push(k) }),
    },
    crypto: globalThis.crypto,
    btoa,
    fetch: fetchAnswer,
    Response: class {
      constructor(
        readonly body: unknown,
        readonly init: { status: number },
      ) {}
      get status() {
        return this.init.status;
      }
    },
    URL,
    setTimeout,
    Promise,
    indexedDB: undefined,
  };
  vm.runInNewContext(src, sandbox);
  const go = (url: string, mode = 'navigate') =>
    new Promise((resolve) => {
      handlers.fetch!({ request: { url, mode }, respondWith: (p: Promise<unknown>) => void p.then(resolve) });
    });
  return Object.assign(go, { deleted });
}

describe('sw.js page loads', () => {
  it('passes a sign-in redirect, 401 or 403 to the browser instead of the cached app', async () => {
    for (const answer of [
      { type: 'opaqueredirect', status: 0 },
      { type: 'basic', status: 401 },
      { type: 'basic', status: 403 },
    ])
      expect(await load(async () => answer)('https://chat.example/')).toBe(answer);
  });

  it('serves the cached shell when the server answers, so the page matches the cached scripts', async () => {
    expect(await load(async () => ({ type: 'basic', status: 200, from: 'network' }))('https://chat.example/')).toBe(
      shell,
    );
  });

  it('serves the cached shell when the server is slow or unreachable', async () => {
    expect(await load(() => new Promise(() => {}))('https://chat.example/')).toBe(shell); // NAV_TIMEOUT_MS, then the cache
    expect(await load(async () => Promise.reject(new TypeError('offline')))('https://chat.example/')).toBe(shell);
  }, 10_000);

  it('never serves a cached copy the server did not serve (one a script of this origin put there)', async () => {
    const net = cached('fresh', 'network');
    const poisoned = cached('<script>evil()</script>');
    const go = load(async () => net, { '/': poisoned, '/vue.runtime.min.js': poisoned, '/app.js': poisoned });
    expect(await go('https://chat.example/')).toBe(net);
    expect(await go('https://chat.example/vue.runtime.min.js', 'no-cors')).toBe(net);
    // A shell file with no hash at all is never served from the cache either.
    expect(await go('https://chat.example/app.js', 'no-cors')).toBe(net);
    await new Promise((r) => setTimeout(r, 10));
    expect(go.deleted.sort()).toEqual(['/', '/app.js', '/vue.runtime.min.js']);
    // Offline, nothing at all beats the wrong thing.
    const off = load(async () => Promise.reject(new TypeError('offline')), { '/': poisoned });
    expect(((await off('https://chat.example/')) as { status: number }).status).toBe(503);
    // A good copy still serves; a worker served without the hashes serves nothing from the cache.
    expect(
      await load(async () => net, { '/vue.runtime.min.js': cached('vue') })(
        'https://chat.example/vue.runtime.min.js',
        'no-cors',
      ),
    ).toMatchObject({ from: 'cache' });
    expect(await load(async () => net, { '/': shell }, RAW)('https://chat.example/')).toBe(net);
  });

  it('leaves other origins, the API, sockets and published apps to the browser', () => {
    const handlers: Record<string, (e: unknown) => void> = {};
    vm.runInNewContext(SW, {
      self: {
        addEventListener: (n: string, fn: (e: unknown) => void) => (handlers[n] = fn),
        skipWaiting: () => {},
        location: { origin: 'https://chat.example' },
      },
      URL,
    });
    for (const url of [
      'https://derp1.tailscale.com/generate_204',
      'https://www.gstatic.com/generate_204',
      'https://chat.example/api/rooms',
      'https://chat.example/ws',
      'https://chat.example/ws/apps/x/~t/s',
      'https://chat.example/apps/x/~t/a.js',
    ]) {
      let answered = false;
      handlers.fetch!({ request: { url, mode: 'cors' }, respondWith: () => (answered = true) });
      expect(answered, url).toBe(false);
    }
  });

  it('leaves page loads of published apps and their entry page to the browser', () => {
    const handlers: Record<string, (e: unknown) => void> = {};
    vm.runInNewContext(SW, {
      self: { addEventListener: (n: string, fn: (e: unknown) => void) => (handlers[n] = fn), skipWaiting: () => {} },
      URL,
    });
    for (const path of ['/apps/x/', '/app-open/x/', '/app-open/x/~sandbox']) {
      let answered = false;
      handlers.fetch!({
        request: { url: `https://chat.example${path}`, mode: 'navigate' },
        respondWith: () => (answered = true),
      });
      expect(answered, path).toBe(false);
    }
  });

  it("leaves the front door's own endpoints to the browser", () => {
    let answered = false;
    const handlers: Record<string, (e: unknown) => void> = {};
    vm.runInNewContext(SW, {
      self: { addEventListener: (n: string, fn: (e: unknown) => void) => (handlers[n] = fn), skipWaiting: () => {} },
      URL,
    });
    handlers.fetch!({
      request: { url: 'https://chat.example/.auth/login/aad', mode: 'navigate' },
      respondWith: () => (answered = true),
    });
    expect(answered).toBe(false);
  });
});
