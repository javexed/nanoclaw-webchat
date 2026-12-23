// /apps/ on the real server: the token is the only credential under /apps/,
// it is never one anywhere else, and NanoClaw's API refuses an opaque page.
import http from 'http';
import type { AddressInfo } from 'net';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { PROXY_ENV, resetServerModules, startServer } from '../test-server.js';

afterEach(resetServerModules);

let upstream: http.Server;
let upPort: number;
let hits = 0;
beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    hits++;
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<html><head></head><body>app ${req.method} ${req.url}</body></html>`);
  });
  upPort = await new Promise<number>((r) =>
    upstream.listen(0, '127.0.0.1', () => r((upstream.address() as AddressInfo).port)),
  );
});
afterAll(() => upstream.close());

const call = (port: number, path: string, headers: Record<string, string> = {}, method = 'GET') =>
  new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
    });
    r.on('error', reject);
    r.end(method === 'GET' || method === 'HEAD' ? undefined : '{}');
  });

async function boot() {
  const { server, wc, port } = await startServer(PROXY_ENV);
  vi.stubEnv('WEBCHAT_APP_PATHS', '1');
  const tokens = await import('./app-token.js');
  tokens.__resetAppTokenForTest(Buffer.alloc(32, 3));
  const store = await import('./store.js');
  await store.createRoute(
    { hostname: 'notes.apps.test', target: `127.0.0.1:${upPort}`, allow: { anyone: true }, minAuth: 'any' },
    null,
  );
  const alice = { 'x-forwarded-user': 'alice@example.com' };
  const entry = await call(port, '/app-open/notes/page', { ...alice, 'Sec-Fetch-Dest': 'document' });
  // The app's address is in the frame of NanoClaw's page around it, never a redirect.
  const loc = (/data-src="([^"]+)"/.exec(entry.body)?.[1] ?? '').replace(/&amp;/g, '&');
  const token = /~([A-Za-z0-9_-]+)\//.exec(loc)?.[1] ?? '';
  return { server, wc, port, alice, entry, loc, token };
}

describe('/apps/ on the real server', () => {
  it('opens the app with a minted token and nothing else, sandboxed', async () => {
    const { server, wc, port, alice, entry, loc, token } = await boot();
    try {
      expect(entry.status).toBe(200);
      expect(entry.headers.location).toBeUndefined();
      expect(loc).toMatch(/^\/apps\/notes\/~[A-Za-z0-9_-]+\/page$/);
      // No sign-in at all: the token is the credential.
      const page = await call(port, loc, { 'Sec-Fetch-Mode': 'navigate' });
      expect(page.status).toBe(200);
      expect(page.body).toContain('app GET /page');
      expect(String(page.headers['content-security-policy'])).toContain('sandbox allow-scripts');
      expect(String(page.headers['content-security-policy'])).not.toContain('allow-same-origin');
      expect(page.headers['referrer-policy']).toBe('no-referrer');
      expect(page.headers['x-frame-options']).toBe('SAMEORIGIN');
      // A sign-in without a token is not let in: it is sent to the entry.
      const signedIn = await call(port, '/apps/notes/page', alice);
      expect(signedIn.status).toBe(302);
      expect(signedIn.headers.location).toBe('/app-open/notes/page');
      // The app's own write: opaque origin, cross-site, still reaches the app.
      const before = hits;
      const write = await call(
        port,
        `/apps/notes/~${token}/save`,
        { Origin: 'null', 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/json' },
        'POST',
      );
      expect(write.status).toBe(200);
      expect(hits).toBe(before + 1);
    } finally {
      await server.stopWebchatServer(wc);
    }
  });

  it('never accepts the token outside /apps/', async () => {
    const { server, wc, port, token } = await boot();
    try {
      expect(token.length).toBeGreaterThan(40);
      for (const headers of <Record<string, string>[]>[
        { Authorization: `Bearer ${token}` },
        { Cookie: `nanoclaw_session=${token}` },
        { 'Sec-WebSocket-Protocol': `bearer.${token}` },
      ]) {
        expect((await call(port, '/api/auth/check', headers)).status).toBe(401);
      }
      expect((await call(port, `/api/auth/check?token=${token}`)).status).toBe(401);
      expect((await call(port, `/api/~${token}/auth/check`)).status).toBe(401);
      expect((await call(port, `/app-open/~${token}/notes/`)).status).not.toBe(200);
    } finally {
      await server.stopWebchatServer(wc);
    }
  });

  it('refuses an opaque or cross-site page on the API, and never allows the null origin', async () => {
    const { server, wc, port, alice } = await boot();
    try {
      const ok = await call(port, '/api/auth/check', alice);
      expect(ok.status).toBe(200);
      const opaque = await call(port, '/api/auth/check', { ...alice, Origin: 'null' });
      expect(opaque.status).toBe(403);
      expect(opaque.headers['access-control-allow-origin']).toBeUndefined();
      const xs = await call(port, '/api/auth/check', {
        ...alice,
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'cors',
      });
      expect(xs.status).toBe(403);
      const nav = await call(port, '/api/auth/check', {
        ...alice,
        'Sec-Fetch-Site': 'cross-site',
        'Sec-Fetch-Mode': 'navigate',
      });
      expect(nav.status).toBe(200);
      const same = await call(port, '/api/auth/check', {
        ...alice,
        Origin: `http://127.0.0.1:${port}`,
        'Sec-Fetch-Site': 'same-origin',
      });
      expect(same.status).toBe(200);
      expect(same.headers['access-control-allow-origin']).toBe(`http://127.0.0.1:${port}`);
      expect((await call(port, '/api/rooms', { ...alice, Origin: 'null' }, 'POST')).status).toBe(403);
    } finally {
      await server.stopWebchatServer(wc);
    }
  });
  it('refuses every non-canonical spelling before routing, so none reaches /api/', async () => {
    const { server, wc, port, alice } = await boot();
    try {
      for (const p of [
        '/APPS/../api/auth/check',
        '/apps\\..\\api/auth/check',
        '//apps/../api/auth/check',
        '/ws/apps/x/../../api/auth/check',
        '/apps/notes/%2e%2e/%2e%2e/api/auth/check',
        '/Apps/notes/',
      ]) {
        const r = await call(port, p, alice);
        expect(r.status, p).toBe(400);
        expect(r.body, p).not.toContain('userId');
      }
      // /ws/apps/ is for WebSockets only.
      expect((await call(port, '/ws/apps/notes/page', alice)).status).toBe(400);
    } finally {
      await server.stopWebchatServer(wc);
    }
  });
  it('lets no request but /sw.js become a service worker, and sw.js knows what it may serve from cache', async () => {
    const { server, wc, port, alice } = await boot();
    try {
      const sw = { ...alice, 'Service-Worker': 'script', 'Sec-Fetch-Dest': 'serviceworker' };
      for (const p of [
        '/api/files/r/0f8fad5b.js',
        '/api/files/r/x.js?y=1',
        '/index.html',
        '/app.js',
        '/apps/notes/x.js',
      ])
        expect((await call(port, p, sw)).status, p).toBe(403);
      const ok = await call(port, '/sw.js', sw);
      expect(ok.status).toBe(200);
      expect(ok.body).not.toContain('__ASSET_HASHES__');
      expect(ok.body).toMatch(/const HASHES = \{"\/[^"]+":"[A-Za-z0-9+/=]{44}"/);
      expect(ok.body).toContain('"/index.html":');
    } finally {
      await server.stopWebchatServer(wc);
    }
  });

  it('ends the person’s app tokens when they sign out, by any sign-in', async () => {
    const { server, wc, port, alice, loc } = await boot();
    try {
      expect((await call(port, loc, { 'Sec-Fetch-Mode': 'navigate' })).status).toBe(200);
      await new Promise((r) => setTimeout(r, 5));
      const out = await call(port, '/auth/logout', { ...alice, 'X-Webchat-CSRF': '1' }, 'POST');
      expect(out.status).toBe(200);
      expect(JSON.parse(out.body)).toEqual({ ok: true });
      const after = await call(port, loc, { Accept: 'application/json' });
      expect(after.status).toBe(401);
      // Signed in at the front door (EasyAuth): its own sign-out is named.
      const edge = await call(
        port,
        '/auth/logout',
        { ...alice, 'X-MS-CLIENT-PRINCIPAL': 'e30=', 'X-Webchat-CSRF': '1' },
        'POST',
      );
      expect(JSON.parse(edge.body)).toEqual({ ok: true, edgeLogout: '/.auth/logout?post_logout_redirect_uri=/' });
    } finally {
      await server.stopWebchatServer(wc);
    }
  });
});
