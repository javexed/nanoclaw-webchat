// /apps/ on the wire: what a hostile visitor sends reaches the app as one
// request of their own, and what a hostile app answers never ends the process.
import http from 'http';
import net from 'net';
import type { AddressInfo } from 'net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PROXY_ENV, resetServerModules, startServer } from '../test-server.js';

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  await resetServerModules();
});

const listen = (s: net.Server): Promise<number> =>
  new Promise((r) => {
    s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port));
  });

async function boot(appPort: number, workloadApp?: string) {
  const { server, wc, port } = await startServer(PROXY_ENV);
  closers.push(() => server.stopWebchatServer(wc));
  vi.stubEnv('WEBCHAT_APP_PATHS', '1');
  const store = await import('./store.js');
  const route = await store.createRoute(
    {
      hostname: 'notes.apps.test',
      target: `127.0.0.1:${appPort}`,
      allow: workloadApp ? { workloadApp } : { anyone: true },
      minAuth: 'any',
    },
    null,
  );
  const tokens = await import('./app-token.js');
  tokens.__resetAppTokenForTest(Buffer.alloc(32, 3));
  const token = (u: string) =>
    tokens.mintAppToken(route.id, { userId: `webchat:${u}`, displayName: u, source: 'oidc' });
  return { port, token };
}

/** Send bytes, and collect what comes back until the server closes or `ms` pass. */
const raw = (port: number, data: string, ms = 500): Promise<string> =>
  new Promise((resolve) => {
    let got = '';
    const s = net.connect(port, '127.0.0.1', () => s.write(data));
    const end = (): void => (clearTimeout(timer), s.destroy(), resolve(got));
    const timer = setTimeout(end, ms);
    s.on('data', (d) => (got += d));
    s.on('error', () => undefined);
    s.on('close', end);
  });

/** An app that notes each request it sees. */
async function notingApp() {
  const seen: Array<{ line: string; user: unknown; auth: unknown; body: string }> = [];
  const s = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const line = `${req.method} ${req.url}`;
      seen.push({ line, user: req.headers['x-nanoclaw-user'], auth: req.headers.authorization, body });
      res.end('ok');
    });
  });
  const port = await listen(s);
  closers.push(() => (s.closeAllConnections(), s.close()));
  return { seen, port };
}

/** An app that answers every connection's first bytes with `answer`, and keeps all it was sent. */
async function rawApp(answer: string) {
  const got: string[] = [];
  const s = net.createServer((c) => {
    c.on('error', () => undefined);
    c.once('data', () => answer && c.write(answer, 'latin1'));
    c.on('data', (d) => got.push(d.toString('latin1')));
    closers.push(() => c.destroy());
  });
  const port = await listen(s);
  closers.push(() => s.close());
  return { got, port };
}

const SMUGGLED = 'POST /admin HTTP/1.1\r\nHost: x\r\nX-NanoClaw-User: owner@example.com\r\nContent-Length: 0\r\n\r\n';

describe('what a visitor sends', () => {
  it.each(['GET', 'HEAD', 'DELETE', 'OPTIONS', 'POST'])(
    'a chunked %s body stays a body, never a second request as someone else',
    async (method) => {
      const app = await notingApp();
      const { port, token } = await boot(app.port);
      const chunk = `${SMUGGLED.length.toString(16)}\r\n${SMUGGLED}\r\n0\r\n\r\n`;
      await raw(
        port,
        `${method} /apps/notes/~${token('mallory')}/a HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n${chunk}`,
      );
      expect(app.seen).toEqual([{ line: `${method} /a`, user: 'mallory', auth: undefined, body: SMUGGLED }]);
    },
  );

  it('sends nothing after a WebSocket handshake until the app has accepted it', async () => {
    const app = await rawApp('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
    const { port, token } = await boot(app.port);
    const out = await raw(
      port,
      `GET /ws/apps/notes/~${token('mallory')}/a HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nContent-Length: 5\r\n\r\n${SMUGGLED}`,
    );
    expect(out).toMatch(/^HTTP\/1\.1 502 /);
    expect(app.got.join('')).toContain('GET /a HTTP/1.1');
    expect(app.got.join('')).not.toContain('/admin');
    expect(app.got.join('').toLowerCase()).not.toContain('content-length');
  });

  it('passes a WebSocket both ways once the app has accepted it, early bytes included', async () => {
    const app = await rawApp(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nhello',
    );
    const { port, token } = await boot(app.port);
    const out = await raw(
      port,
      `GET /ws/apps/notes/~${token('alice')}/a HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\nearly-bytes`,
    );
    expect(out).toMatch(/^HTTP\/1\.1 101 [\s\S]*hello$/);
    expect(app.got.join('')).toMatch(/\r\n\r\nearly-bytes$/);
  });

  it("drops a Basic password behind a sign-in proxy (it may be the proxy's), keeps the app's own bearer", async () => {
    const app = await notingApp();
    const { port, token } = await boot(app.port);
    for (const auth of ['Basic dTpw', 'Bearer app-own'])
      await raw(
        port,
        `GET /apps/notes/~${token('alice')}/a HTTP/1.1\r\nHost: x\r\nAuthorization: ${auth}\r\nConnection: close\r\n\r\n`,
      );
    expect(app.seen.map((s) => s.auth)).toEqual([undefined, 'Bearer app-own']);
  });

  it('serves the key an app checks identities with, without a token', async () => {
    const app = await notingApp();
    const { port } = await boot(app.port);
    const out = await raw(port, 'GET /apps/notes/.nanoclaw/jwks.json HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    expect(out).toMatch(/^HTTP\/1\.1 200 /);
    expect(JSON.parse(/\{.*\}/.exec(out)![0]).keys[0]).toMatchObject({ kty: 'EC', alg: 'ES256' });
    expect(out).not.toContain('"d"');
    expect(app.seen).toEqual([]);
  });
});

it('an app that refuses a large upload before reading it is heard', async () => {
  const s = http.createServer((_req, res) => {
    res.writeHead(401, { 'Content-Type': 'text/plain' });
    res.end('sign in first');
  });
  const appPort = await listen(s);
  closers.push(() => (s.closeAllConnections(), s.close()));
  const { port, token } = await boot(appPort);
  const status = await new Promise<number>((resolve, reject) => {
    const r = http.request(
      { host: '127.0.0.1', port, path: `/apps/notes/~${token('alice')}/up`, method: 'POST', agent: false },
      (res) => (res.resume(), resolve(res.statusCode ?? 0)),
    );
    r.on('error', reject);
    r.end(Buffer.alloc(30 * 1024 * 1024));
  });
  expect(status).toBe(401);
});

describe('a visitor who leaves while the app is being reached', () => {
  /** Every connection to the app waits this long first (a sleeping stack waking). */
  async function slowTunnel(ms: number): Promise<void> {
    const t = await import('../workload-tunnel.js');
    t.registerWorkloadTunnel(async () => new Promise((r) => setTimeout(() => r(null), ms)));
    closers.push(() => t.__resetWorkloadTunnelsForTest());
  }

  it('a reset WebSocket does not end the process, and holds nothing', async () => {
    const app = await rawApp('');
    const { port, token } = await boot(app.port);
    await slowTunnel(200);
    const before = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    const thrown: unknown[] = [];
    const note = (e: unknown): void => void thrown.push(e);
    process.on('uncaughtException', note);
    try {
      const s = net.connect(port, '127.0.0.1');
      s.on('error', () => undefined);
      s.write(
        `GET /ws/apps/notes/~${token('alice')}/a HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
          'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
      );
      await new Promise((r) => setTimeout(r, 80));
      s.resetAndDestroy();
      await new Promise((r) => setTimeout(r, 300));
      expect(thrown).toEqual([]);
      expect(app.got).toEqual([]);
      const { __upstreamSlotsForTest } = await import('./paths.js');
      expect(__upstreamSlotsForTest().sockets).toBe(0);
    } finally {
      process.off('uncaughtException', note);
      for (const l of before) process.on('uncaughtException', l);
    }
  });

  it('an aborted request gives its slot back', async () => {
    const app = await notingApp();
    const { port, token } = await boot(app.port);
    await slowTunnel(200);
    for (let i = 0; i < 3; i++) await raw(port, `GET /apps/notes/~${token('alice')}/a HTTP/1.1\r\nHost: x\r\n\r\n`, 60);
    await new Promise((r) => setTimeout(r, 300));
    const { __upstreamSlotsForTest } = await import('./paths.js');
    expect(__upstreamSlotsForTest().requests).toBe(0);
    expect(app.seen).toEqual([]);
  });
});

it('an app opened here counts as used, so it is renewed before it expires', async () => {
  const app = await notingApp();
  const { port, token } = await boot(app.port, 'app-1');
  const { registerWorkloadAppAccess } = await import('./authorize.js');
  let may = false;
  registerWorkloadAppAccess(async () => may);
  const opened = await import('../../../modules/workloads/opened.js');
  const routes = await import('../../../modules/workloads/routes.js');
  opened.__resetOpenedForTest();
  const wrote = vi.spyOn(routes, 'noteRouteOpened').mockResolvedValue(undefined);
  const open = () => raw(port, `GET /apps/notes/~${token('alice')}/a HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
  await open();
  expect(app.seen).toEqual([]);
  // Refused: not a use.
  expect(await opened.noteOpened('app-1', 0, async () => undefined)).toBe(true);
  opened.__resetOpenedForTest();
  may = true;
  await open();
  expect(app.seen).toHaveLength(1);
  // Written a moment ago by the request itself.
  expect(await opened.noteOpened('app-1', Date.now(), async () => undefined)).toBe(false);
  wrote.mockRestore();
});

describe('what an app answers', () => {
  it.each([
    ['a status below 200', 'HTTP/1.1 099 x\r\nContent-Type: text/plain\r\nContent-Length: 1\r\n\r\nx'],
    ['a status above 599', 'HTTP/1.1 999 x\r\nContent-Type: text/html\r\nContent-Length: 1\r\n\r\nx'],
    ['an upgrade nobody asked for', 'HTTP/1.1 101 x\r\nConnection: upgrade\r\nUpgrade: foo\r\n\r\nx'],
  ])('%s is a 502, and NanoClaw goes on', async (_what, answer) => {
    const app = await rawApp(answer);
    const { port, token } = await boot(app.port);
    const before = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    const thrown: unknown[] = [];
    const note = (e: unknown): void => void thrown.push(e);
    process.on('uncaughtException', note);
    try {
      const out = await raw(
        port,
        `GET /apps/notes/~${token('alice')}/a HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`,
      );
      expect(thrown).toEqual([]);
      expect(out).toMatch(/^HTTP\/1\.1 502 /);
      expect(out).toContain('sandbox allow-scripts');
    } finally {
      process.off('uncaughtException', note);
      for (const l of before) process.on('uncaughtException', l);
    }
  });

  it.each(['text/html', 'application/xhtml+xml', 'image/svg+xml', 'text/xml; charset=utf-8'])(
    'a page of type %s opened on its own goes back under the bar',
    async (type) => {
      const app = await rawApp(`HTTP/1.1 200 OK\r\nContent-Type: ${type}\r\nContent-Length: 1\r\n\r\nx`);
      const { port, token } = await boot(app.port);
      const out = await raw(
        port,
        `GET /apps/notes/~${token('alice')}/a HTTP/1.1\r\nHost: x\r\nSec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: document\r\nConnection: close\r\n\r\n`,
      );
      expect(out).toMatch(/^HTTP\/1\.1 302 [\s\S]*location: \/app-open\/notes\/a\r\n/i);
    },
  );

  it.each([
    ['its header', 'text/html; charset=ISO-8859-1', '<p>caf\xe9</p>'],
    ['the page itself', 'text/html', '<meta charset="windows-1252"><p>caf\xe9</p>'],
    ['nothing (UTF-8)', 'text/html', '<p>caf\xc3\xa9</p>'],
    ['the page, wrongly as UTF-16', 'text/html', '<meta charset="utf-16"><p>caf\xc3\xa9</p>'],
  ])('a page keeps its letters whatever its encoding, said by %s', async (_by, type, page) => {
    const app = await rawApp(
      `HTTP/1.1 200 OK\r\nContent-Type: ${type}\r\nContent-Length: ${page.length}\r\nConnection: close\r\n\r\n${page}`,
    );
    const { port, token } = await boot(app.port);
    const out = await raw(
      port,
      `GET /apps/notes/~${token('alice')}/a HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`,
    );
    expect(out).toContain('<p>café</p>');
    expect(out.toLowerCase()).toContain('content-type: text/html; charset=utf-8');
  });
});
