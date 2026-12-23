/**
 * Boot-gate tests — verifies the server's two startup refusals:
 *   1. Bind to non-loopback host with no auth method configured.
 *   2. Bearer token shorter than the minimum length.
 *
 * Each scenario boots the server module against its own env snapshot, then
 * tears down — same `vi.resetModules()` pattern as auth.test.ts.
 */
import { describe, it, expect, afterEach } from 'vitest';

import { httpRequest, loadServer, noopHooks, portOf, resetServerModules } from './test-server.js';

afterEach(resetServerModules);

describe('startWebchatServer — boot gate', () => {
  it('refuses to bind to 0.0.0.0 without any explicit auth', async () => {
    const { server } = await loadServer({
      WEBCHAT_HOST: '0.0.0.0',
      WEBCHAT_PORT: '0', // ephemeral; would have bound but we expect throw first
      WEBCHAT_TOKEN: '',
      WEBCHAT_TAILSCALE: '',
      WEBCHAT_TRUSTED_PROXY_IPS: '',
    });
    await expect(server.startWebchatServer(noopHooks)).rejects.toThrow(/no auth method configured/i);
  });

  it('refuses to start with a bearer token shorter than 24 chars', async () => {
    const { server } = await loadServer({
      WEBCHAT_HOST: '127.0.0.1',
      WEBCHAT_PORT: '0',
      WEBCHAT_TOKEN: 'short',
    });
    await expect(server.startWebchatServer(noopHooks)).rejects.toThrow(/at least 24/);
  });

  it('starts on loopback with no auth (the legitimate localhost case)', async () => {
    const { server } = await loadServer({
      WEBCHAT_HOST: '127.0.0.1',
      WEBCHAT_PORT: '0',
      WEBCHAT_TOKEN: '',
    });
    const wc = await server.startWebchatServer(noopHooks);
    try {
      expect(wc.host).toBe('127.0.0.1');
      // Server stores the configured port (0 = ephemeral); resolution to a
      // bound port lives on the underlying http server's address(). The
      // important assertion is that startWebchatServer resolved at all.
      expect(wc.http.listening).toBe(true);
    } finally {
      await server.stopWebchatServer(wc);
    }
  });

  it('starts on 0.0.0.0 with a strong bearer token', async () => {
    const { server } = await loadServer({
      WEBCHAT_HOST: '0.0.0.0',
      WEBCHAT_PORT: '0',
      WEBCHAT_TOKEN: 'a'.repeat(32),
    });
    const wc = await server.startWebchatServer(noopHooks);
    try {
      expect(wc.host).toBe('0.0.0.0');
    } finally {
      await server.stopWebchatServer(wc);
    }
  });

  it('sets CSP + nosniff + frame headers on every response', async () => {
    const http = await import('http');
    const { server } = await loadServer({ WEBCHAT_HOST: '127.0.0.1', WEBCHAT_PORT: '0', WEBCHAT_TOKEN: '' });
    const wc = await server.startWebchatServer(noopHooks);
    try {
      const addr = wc.http.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const headers = await new Promise<Record<string, string | string[] | undefined>>((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, path: '/', method: 'GET' }, (res) => {
          res.resume();
          resolve(res.headers);
        });
        r.on('error', reject);
        r.end();
      });
      const csp = String(headers['content-security-policy'] ?? '');
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'"); // the load-bearing XSS guard
      expect(csp).toContain("object-src 'none'");
      // No outside host unless WEBCHAT_INTERNET_PROBE=1.
      expect(csp).not.toMatch(/derp1\.tailscale\.com|gstatic\.com/);
      expect(headers['x-content-type-options']).toBe('nosniff');
      expect(headers['x-frame-options']).toBe('DENY');
    } finally {
      await server.stopWebchatServer(wc);
    }
  });

  it('with /apps/ on, the CSP names each NanoClaw file instead of the whole origin', async () => {
    const http = await import('http');
    const { server } = await loadServer({
      WEBCHAT_HOST: '127.0.0.1',
      WEBCHAT_PORT: '0',
      WEBCHAT_TOKEN: '',
      WEBCHAT_APP_PATHS: '1',
    });
    const wc = await server.startWebchatServer(noopHooks);
    try {
      const addr = wc.http.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const headers = await new Promise<Record<string, string | string[] | undefined>>((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, path: '/', method: 'GET' }, (res) => {
          res.resume();
          resolve(res.headers);
        });
        r.on('error', reject);
        r.end();
      });
      const csp = String(headers['content-security-policy'] ?? '');
      const host = `127.0.0.1:${port}`;
      expect(csp).toContain("default-src 'none'");
      // The load-bearing XSS guard: NanoClaw's own files only, never 'self'
      // (published apps share this origin under /apps/).
      expect(csp).toContain(`script-src ${host}/app.js `);
      expect(csp).not.toMatch(/(script|style|connect|worker)-src[^;]*'self'/);
      expect(csp).not.toMatch(/\/apps\//);
      expect(csp).toContain(`connect-src ${host}/api/ ${host}/ws `);
      // The chat socket: a scheme-less source does not match ws:/wss:.
      expect(csp).toContain(`ws://${host}/ws wss://${host}/ws;`);
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain(`frame-src ${host}/api/files/;`);
      // No outside host unless WEBCHAT_INTERNET_PROBE=1.
      expect(csp).not.toMatch(/derp1\.tailscale\.com|gstatic\.com/);
      expect(csp).toContain(`img-src ${host}/api/ ${host}/logo-light.svg `);
      expect(csp).not.toMatch(/img-src[^;]*'self'/);
      expect(headers['x-content-type-options']).toBe('nosniff');
      expect(headers['x-frame-options']).toBe('DENY');
    } finally {
      await server.stopWebchatServer(wc);
    }
  });

  it('refuses odd path spellings and opaque API reads only while /apps/ is on', async () => {
    const http = await import('http');
    const status = (port: number, path: string, headers: Record<string, string> = {}) =>
      new Promise<number>((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        r.on('error', reject);
        r.end();
      });
    for (const on of [false, true]) {
      const { server } = await loadServer({
        WEBCHAT_HOST: '127.0.0.1',
        WEBCHAT_PORT: '0',
        WEBCHAT_TOKEN: '',
        WEBCHAT_APP_PATHS: on ? '1' : '',
      });
      const wc = await server.startWebchatServer(noopHooks);
      try {
        const addr = wc.http.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        expect((await status(port, '/%61pp.js')) === 400, `spelling ${on}`).toBe(on);
        expect((await status(port, '/api/auth/check', { Origin: 'null' })) === 403, `opaque read ${on}`).toBe(on);
      } finally {
        await server.stopWebchatServer(wc);
      }
    }
  });

  it('names the outside probe hosts and tells the page only with WEBCHAT_INTERNET_PROBE=1', async () => {
    const http = await import('http');
    const get = (port: number, path: string) =>
      new Promise<{ headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
          let body = '';
          res.on('data', (d) => (body += d));
          res.on('end', () => resolve({ headers: res.headers, body }));
        });
        r.on('error', reject);
        r.end();
      });
    for (const on of [false, true]) {
      const { server } = await loadServer({
        WEBCHAT_HOST: '127.0.0.1',
        WEBCHAT_PORT: '0',
        WEBCHAT_TOKEN: '',
        WEBCHAT_INTERNET_PROBE: on ? '1' : '',
      });
      const wc = await server.startWebchatServer(noopHooks);
      try {
        const addr = wc.http.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const page = await get(port, '/');
        expect(String(page.headers['content-security-policy']).includes('https://www.gstatic.com'), String(on)).toBe(
          on,
        );
        const info = JSON.parse((await get(port, '/api/auth/info')).body) as { internetProbe?: boolean };
        expect(info.internetProbe === true, String(on)).toBe(on);
      } finally {
        await server.stopWebchatServer(wc);
      }
    }
  });

  it('serves the PWA shell (login screen) pre-auth while still gating data endpoints', async () => {
    // Token-only deployment (0.0.0.0 + bearer, no localhost auto-pass): the app
    // shell must load so the user can reach the token field, but /api/* stays
    // gated. Regression guard for the chicken-and-egg where static was 401'd.
    const http = await import('http');
    const { server } = await loadServer({
      WEBCHAT_HOST: '0.0.0.0',
      WEBCHAT_PORT: '0',
      WEBCHAT_TOKEN: 'a'.repeat(32),
    });
    const wc = await server.startWebchatServer(noopHooks);
    try {
      const addr = wc.http.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const get = (p: string) =>
        new Promise<{ status: number; body: string; type: string }>((resolve, reject) => {
          const r = http.request({ host: '127.0.0.1', port, path: p, method: 'GET' }, (res) => {
            let body = '';
            res.on('data', (c) => (body += c));
            res.on('end', () =>
              resolve({ status: res.statusCode ?? 0, body, type: String(res.headers['content-type'] ?? '') }),
            );
          });
          r.on('error', reject);
          r.end();
        });
      // index.html shell is reachable WITHOUT a token (it holds the login form)…
      const index = await get('/');
      expect(index.status).toBe(200);
      expect(index.type).toContain('text/html');
      // …but data endpoints still demand the token even from loopback (a bearer
      // method is configured, so localhost does not auto-pass).
      const gated = await get('/api/overview');
      expect(gated.status).toBe(401);
      expect(JSON.parse(gated.body)).toMatchObject({ error: 'Unauthorized' });
    } finally {
      await server.stopWebchatServer(wc);
    }
  });

  it('refuses to disable the bearer token when no alternative auth method is live', async () => {
    const TOKEN = 'a'.repeat(32);
    const { server } = await loadServer({ WEBCHAT_HOST: '0.0.0.0', WEBCHAT_PORT: '0', WEBCHAT_TOKEN: TOKEN });
    const wc = await server.startWebchatServer(noopHooks);
    try {
      const port = portOf(wc);
      const res = await httpRequest(
        port,
        'PUT',
        '/api/webchat/auth/bearer',
        { Authorization: `Bearer ${TOKEN}`, 'X-Webchat-CSRF': '1', 'Content-Type': 'application/json' },
        JSON.stringify({ active: false }),
      );
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body).error).toMatch(/Tailscale|SSO|trusted-proxy/i);
      // The token must still authenticate — nothing was disabled.
      const check = await httpRequest(port, 'GET', '/api/auth/check', { Authorization: `Bearer ${TOKEN}` });
      expect(check.status).toBe(200);
    } finally {
      await server.stopWebchatServer(wc);
    }
  });

  it('marketplace toggle gates MCP + skills endpoints (default off, owner enables)', async () => {
    const TOKEN = 'a'.repeat(32);
    const { server } = await loadServer({ WEBCHAT_HOST: '0.0.0.0', WEBCHAT_PORT: '0', WEBCHAT_TOKEN: TOKEN });
    const wc = await server.startWebchatServer(noopHooks);
    try {
      const port = portOf(wc);
      const auth = { Authorization: `Bearer ${TOKEN}` };
      const csrf = { ...auth, 'X-Webchat-CSRF': '1', 'Content-Type': 'application/json' };
      // Default: DISABLED (opt-in), owner can edit — both surfaces 403.
      const f0 = await httpRequest(port, 'GET', '/api/webchat/features', auth);
      expect(f0.status).toBe(200);
      expect(JSON.parse(f0.body)).toMatchObject({ marketplaceEnabled: false, canEdit: true });
      const skills0 = await httpRequest(port, 'GET', '/api/skills', auth);
      expect(skills0.status).toBe(403);
      expect(JSON.parse(skills0.body).error).toMatch(/marketplace/i);
      const mcp0 = await httpRequest(port, 'GET', '/api/mcp-servers', auth);
      expect(mcp0.status).toBe(403);
      // Owner enables it → the marketplace gate clears.
      const put = await httpRequest(
        port,
        'PUT',
        '/api/webchat/features',
        csrf,
        JSON.stringify({ marketplaceEnabled: true }),
      );
      expect(put.status).toBe(200);
      expect(JSON.parse(put.body).marketplaceEnabled).toBe(true);
      const skills = await httpRequest(port, 'GET', '/api/skills', auth);
      expect(skills.status).not.toBe(403);
      // Owner disables again → 403 returns with the marketplace message.
      await httpRequest(port, 'PUT', '/api/webchat/features', csrf, JSON.stringify({ marketplaceEnabled: false }));
      const skills2 = await httpRequest(port, 'GET', '/api/skills', auth);
      expect(skills2.status).toBe(403);
      expect(JSON.parse(skills2.body).error).toMatch(/marketplace/i);
    } finally {
      await server.stopWebchatServer(wc);
    }
  });

  it('arms/reads the first-tailscale-owner flag (owner only)', async () => {
    const TOKEN = 'a'.repeat(32);
    const { server } = await loadServer({ WEBCHAT_HOST: '0.0.0.0', WEBCHAT_PORT: '0', WEBCHAT_TOKEN: TOKEN });
    const wc = await server.startWebchatServer(noopHooks);
    try {
      const port = portOf(wc);
      const auth = { Authorization: `Bearer ${TOKEN}` };
      const csrf = { ...auth, 'X-Webchat-CSRF': '1', 'Content-Type': 'application/json' };
      const g0 = await httpRequest(port, 'GET', '/api/webchat/tailscale-owner', auth);
      expect(g0.status).toBe(200);
      expect(JSON.parse(g0.body)).toMatchObject({ armed: false, canEdit: true });
      const put = await httpRequest(port, 'PUT', '/api/webchat/tailscale-owner', csrf, JSON.stringify({ armed: true }));
      expect(put.status).toBe(200);
      expect(JSON.parse(put.body).armed).toBe(true);
      const g1 = await httpRequest(port, 'GET', '/api/webchat/tailscale-owner', auth);
      expect(JSON.parse(g1.body).armed).toBe(true);
    } finally {
      await server.stopWebchatServer(wc);
    }
  });

  it('exposes tailscale-serve state to owner (GET) and CSRF-gates the enable action', async () => {
    const TOKEN = 'a'.repeat(32);
    const { server } = await loadServer({ WEBCHAT_HOST: '0.0.0.0', WEBCHAT_PORT: '0', WEBCHAT_TOKEN: TOKEN });
    const wc = await server.startWebchatServer(noopHooks);
    try {
      const port = portOf(wc);
      const auth = { Authorization: `Bearer ${TOKEN}` };
      // GET is read-only (`tailscale status`) — safe regardless of whether a
      // daemon is present. Assert the shape, not machine-dependent values.
      const g = await httpRequest(port, 'GET', '/api/webchat/tailscale-https', auth);
      expect(g.status).toBe(200);
      expect(typeof JSON.parse(g.body).available).toBe('boolean');
      // POST without the CSRF header is refused BEFORE any `tailscale serve`
      // runs — deliberately no CSRF'd POST here so the test never mutates real
      // serve config; the enable paths are covered in tailscale-serve.test.ts.
      const p = await httpRequest(port, 'POST', '/api/webchat/tailscale-https', auth);
      expect(p.status).toBe(403);
    } finally {
      await server.stopWebchatServer(wc);
    }
  });

  it('GET /api/webchat/auth reports the caller session source (gates the retire prompt)', async () => {
    const TOKEN = 'a'.repeat(32);
    const { server } = await loadServer({
      WEBCHAT_HOST: '0.0.0.0',
      WEBCHAT_PORT: '0',
      WEBCHAT_TOKEN: TOKEN,
      WEBCHAT_TRUSTED_PROXY_IPS: '127.0.0.1',
      WEBCHAT_TRUSTED_PROXY_HEADER: 'x-forwarded-user',
    });
    const wc = await server.startWebchatServer(noopHooks);
    try {
      const port = portOf(wc);
      // Proxy identity authenticates first → becomes owner (first-login), so the
      // owner-gated GET returns 200. sessionSource='proxy-header' is the non-bearer
      // signal the client uses to safely offer the retire prompt (bearer sessions
      // report 'bearer' and are suppressed, since the endpoint refuses a self-lockout).
      const viaProxy = await httpRequest(port, 'GET', '/api/webchat/auth', { 'x-forwarded-user': 'alice' });
      expect(viaProxy.status).toBe(200);
      const info = JSON.parse(viaProxy.body);
      expect(info.sessionSource).toBe('proxy-header');
      expect(info.canDisableBearer).toBe(true);
    } finally {
      await server.stopWebchatServer(wc);
    }
  });

  it('disables the bearer token when a trusted-proxy method is live and used', async () => {
    const TOKEN = 'a'.repeat(32);
    const { server } = await loadServer({
      WEBCHAT_HOST: '0.0.0.0',
      WEBCHAT_PORT: '0',
      WEBCHAT_TOKEN: TOKEN,
      WEBCHAT_TRUSTED_PROXY_IPS: '127.0.0.1',
      WEBCHAT_TRUSTED_PROXY_HEADER: 'x-forwarded-user',
    });
    const wc = await server.startWebchatServer(noopHooks);
    try {
      const port = portOf(wc);
      // Authenticate via the proxy header (source='proxy-header', not bearer) so
      // the self-lockout guard is satisfied and the alt method is proven usable.
      const proxyHdr = { 'x-forwarded-user': 'alice', 'X-Webchat-CSRF': '1', 'Content-Type': 'application/json' };
      const res = await httpRequest(
        port,
        'PUT',
        '/api/webchat/auth/bearer',
        proxyHdr,
        JSON.stringify({ active: false }),
      );
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body).bearerActive).toBe(false);
      // The bearer token no longer authenticates…
      const withToken = await httpRequest(port, 'GET', '/api/auth/check', { Authorization: `Bearer ${TOKEN}` });
      expect(withToken.status).toBe(401);
      // …but the proxy method still does.
      const withProxy = await httpRequest(port, 'GET', '/api/auth/check', { 'x-forwarded-user': 'alice' });
      expect(withProxy.status).toBe(200);
    } finally {
      await server.stopWebchatServer(wc);
    }
  });
});

describe('the Tailscale Serve listener', () => {
  const freePort = async (): Promise<number> => {
    const net = await import('net');
    return new Promise((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });
  };

  it("believes Serve's login header on its own port and not on the main one", async () => {
    const servePort = await freePort();
    const { server } = await loadServer({
      WEBCHAT_HOST: '127.0.0.1',
      WEBCHAT_PORT: '0',
      WEBCHAT_TOKEN: '',
      WEBCHAT_TAILSCALE: 'true',
      WEBCHAT_TRUSTED_PROXY_IPS: '',
      WEBCHAT_SERVE_PORT: String(servePort),
    });
    const wc = await server.startWebchatServer(noopHooks);
    try {
      expect(wc.serveListener?.listening).toBe(true);
      const login = { 'tailscale-user-login': 'alice@example.com' };
      expect((await httpRequest(servePort, 'GET', '/api/me/handle', login)).status).toBe(200);
      // The main port is where a tunnel or local proxy would forward a forged header.
      expect((await httpRequest(portOf(wc), 'GET', '/api/me/handle', login)).status).toBe(401);
    } finally {
      await server.stopWebchatServer(wc);
    }
    expect(wc.serveListener?.listening).toBe(false);
  });

  it('can be turned off', async () => {
    const { server } = await loadServer({
      WEBCHAT_HOST: '127.0.0.1',
      WEBCHAT_PORT: '0',
      WEBCHAT_TOKEN: '',
      WEBCHAT_SERVE_PORT: 'off',
    });
    const wc = await server.startWebchatServer(noopHooks);
    try {
      expect(wc.serveListener).toBeNull();
    } finally {
      await server.stopWebchatServer(wc);
    }
  });
});
