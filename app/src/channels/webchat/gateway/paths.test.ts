import http from 'http';
import net, { type AddressInfo } from 'net';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const OPEN_ID = vi.hoisted(() => 'open.apps.example.com');
const h = vi.hoisted(() => ({
  auth: { ok: true, userId: 'webchat:alice@example.com', displayName: 'Alice', source: 'proxy-header' } as Record<
    string,
    unknown
  >,
  routes: [] as unknown[],
  owner: true,
  audits: [] as Array<{ type: string; actor: string; reason?: string; detail?: Record<string, unknown> }>,
}));
vi.mock('../auth.js', () => ({
  authenticateRequest: async () => h.auth,
  oidcLoginEnabled: () => true,
  viaTrustedProxy: () => false,
}));
vi.mock('../roles.js', () => ({ isOwner: async () => h.owner, isGlobalAdmin: async () => false }));
vi.mock('../access.js', () => ({ canAccessRoom: async () => false, canAccessRoomRef: async () => false }));
vi.mock('../../../modules/workloads/gateway/keys.js', () => ({
  IDENTITY_TTL_S: 300,
  signIdentity: () => 'signed',
  jwks: () => ({}),
}));
vi.mock('../../../audit.js', async (orig) => ({
  ...(await orig<object>()),
  audit: (e: (typeof h.audits)[number]) => void h.audits.push(e),
}));
vi.mock('./store.js', async (orig) => ({ ...(await orig<object>()), listRoutes: async () => h.routes }));

import { WebSocket as WsClient, WebSocketServer } from 'ws';

import { getDb, initTestDb } from '../../../db/connection.js';
import { runMigrations } from '../../../db/migrations/index.js';

import {
  __resetAppTokenForTest,
  __trackedForTest,
  endAppTokensFor,
  mintAppToken,
  stillLive,
  TOKEN_IDLE_MS,
  TOKEN_MAX_MS,
  verifyAppToken,
} from './app-token.js';
import { __resetJarsForTest, clearJarsForRoute, clearJarsForUser, cookieHeader, storeCookies } from './cookie-jar.js';
import {
  allowedRequestHeaders,
  handleAppEntry,
  handleAppPath,
  handleAppSocket,
  keptResponseHeader,
  __rewriteSlotsForTest,
  __setSocketRecheckForTest,
  __setTimingForTest,
  MAX_REWRITE_BYTES,
  MAX_REWRITES,
  MAX_REWRITES_PER_ROUTE,
  MAX_REWRITTEN_BYTES,
  MAX_SOCKETS_PER_CALLER,
  MAX_UPSTREAM_PER_CALLER,
  takeUpstreamSlot,
  __upstreamSlotsForTest,
  parseHandshake,
  RewriteTooLarge,
  takeRewriteSlot,
  rewriteLocation,
  rootPaths,
  routeForName,
  startingPage,
  stripStartParam,
  credentialed,
  coopFor,
  COOP_FALLBACK,
  COOP_NO_OPENER,
  leavingPage,
  sandboxCsp,
  SANDBOX_CSP,
  unsafeAppPath,
  withShim,
} from './paths.js';
import {
  __resetWorkloadTunnelsForTest,
  registerWorkloadDown,
  registerWorkloadStarting,
  registerWorkloadWaking,
} from '../workload-tunnel.js';
import { FRAME_JS } from './app-bar.js';
import { WRAPPER_JS } from './relay.js';
import type { GatewayRoute } from './store.js';

const route = (hostname: string, target: string, extra: Partial<GatewayRoute> = {}): GatewayRoute =>
  ({
    id: hostname,
    hostname,
    target,
    allow: {},
    minAuth: 'any',
    enabled: true,
    expiresAt: null,
    maxUploadMb: null,
    easyauthHeaders: false,
    ...extra,
  }) as GatewayRoute;

const alice = { userId: 'webchat:alice@example.com', displayName: 'Alice', source: 'proxy-header' };
const NOTES = 'notes.apps.example.com';
const OPEN = OPEN_ID;

let upstream: http.Server;
let seen: http.IncomingMessage | null = null;
let nc: http.Server;
let ncPort: number;
let wsSeen: http.IncomingMessage | null = null;
let raw: net.Server;
const OK101 =
  'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: x';
const RAW_ANSWERS: Record<string, string> = {
  good: `${OK101}\r\nSet-Cookie: k=1; Path=/\r\nX-Other: 1\r\n\r\n`,
  'bare-lf': `${OK101}\nSet-Cookie: evil=1; Path=/\r\n\r\n`,
  'bare-cr': `${OK101}\rSet-Cookie: evil=1; Path=/\r\n\r\n`,
  'status-lf': 'HTTP/1.1 101 Switching Protocols\nSet-Cookie: evil=1; Path=/\r\nUpgrade: websocket\r\n\r\n',
  'not-101': 'HTTP/1.1 200 OK\r\nSet-Cookie: evil=1; Path=/\r\nContent-Length: 0\r\n\r\n',
  'http-lf': 'HTTP/1.1 200 OK\nContent-Type: text/plain\nSet-Cookie: evil=1\nContent-Length: 2\n\nok',
};

beforeAll(async () => {
  await initTestDb();
  await runMigrations(getDb());
  upstream = http.createServer((req, res) => {
    seen = req;
    const p = (req.url ?? '/').split('?')[0];
    const redirects: Record<string, string> = {
      '/go': '/login',
      '/go-rel': 'next',
      '/go-own': `http://${NOTES}/home`,
      '/go-nc': '//nc.example/api/auth/check',
      '/go-nc-abs': 'https://nc.example/api/auth/check',
      '/go-backslash': '/\\nc.example/api',
      '/go-out': 'https://example.org/x',
    };
    if (redirects[p]) {
      res.writeHead(302, { Location: redirects[p] });
      return res.end();
    }
    if (p === '/login') {
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Set-Cookie': ['sid=s1; Path=/; HttpOnly', 'pref=a; Path=/app'],
      });
      return res.end('logged in');
    }
    if (p === '/data.json') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      return res.end('{"ok":true}');
    }
    if (p === '/big') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      const chunk = Buffer.alloc(512 * 1024, 'a');
      for (let i = 0; i < 3; i++) res.write(chunk);
      return res.end();
    }
    if (p === '/big-declared') {
      res.writeHead(200, { 'Content-Type': 'text/css', 'Content-Length': String(2 * 1024 * 1024) });
      return res.end();
    }
    if (p === '/headers') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=60',
        NEL: '{"report_to":"x"}',
        'Report-To': '{"group":"x"}',
        'Reporting-Endpoints': 'x="https://e.example"',
        'X-Accel-Redirect': '/api/auth/check',
        'Accept-CH': 'Sec-CH-UA',
        'Set-Login': 'logged-in',
        Refresh: '0;url=/api/',
        'Clear-Site-Data': '"*"',
        'X-Custom': '1',
        'WWW-Authenticate': 'Basic realm="nanoclaw"',
        ETag: '"e1"',
      });
      return res.end('{}');
    }
    if (p === '/spa') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(
        '<html><head><script type="module" crossorigin src="/assets/index.js"></script>' +
          '<link rel="stylesheet" crossorigin href="/assets/index.css"></head><body></body></html>',
      );
    }
    if (p === '/links') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(' src=/'.repeat(Math.floor(MAX_REWRITE_BYTES / 6)));
    }
    if (p === '/trickle') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.write('<html>');
      return; // never ends
    }
    if (p === '/upload') {
      let n = 0;
      req.on('data', (c: Buffer) => (n += c.length));
      req.on('end', () => res.writeHead(200, { 'Content-Type': 'text/plain' }).end(`got ${n}`));
      return;
    }
    if (p === '/echo') {
      let body = '';
      req.on('data', (c: Buffer) => (body += c));
      req.on('end', () =>
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            method: req.method,
            url: req.url,
            type: req.headers['content-type'] ?? null,
            auth: req.headers.authorization ?? null,
            body,
          }),
        ),
      );
      return;
    }
    if (p === '/fonts.css') {
      res.writeHead(200, { 'Content-Type': 'text/css' });
      return res.end(
        '@font-face{src:url(/assets/i.woff2) format("woff2"),url(/assets/i.ttf)}i{background:url(/img/a.png)}',
      );
    }
    if (p === '/assets/i.woff2') {
      res.writeHead(200, { 'Content-Type': 'font/woff2' });
      return res.end('W2');
    }
    if (p === '/style.css') {
      res.writeHead(200, { 'Content-Type': 'text/css' });
      return res.end('body{background:url(/img/a.png)}');
    }
    res.writeHead(200, {
      'Content-Type': 'text/html',
      'Service-Worker-Allowed': '/',
      'Content-Security-Policy': "default-src 'self'",
    });
    res.end(
      `<html><head><title>t</title></head><body><a href="/node/1">n</a>app:${req.method}:${req.url}</body></html>`,
    );
  });
  const up = await new Promise<number>((r) =>
    upstream.listen(0, '127.0.0.1', () => r((upstream.address() as AddressInfo).port)),
  );
  // An app that answers with whatever bytes a test asks for.
  raw = net.createServer((sock) => {
    let got = '';
    sock.on('data', (c) => {
      got += c.toString('latin1');
      if (!got.includes('\r\n\r\n')) return;
      const path = got.split(' ')[1] ?? '/';
      const answer = RAW_ANSWERS[path.replace(/^\//, '')];
      if (answer !== undefined) sock.write(answer);
    });
    sock.on('error', () => undefined);
  });
  const rawPort = await new Promise<number>((r) =>
    raw.listen(0, '127.0.0.1', () => r((raw.address() as AddressInfo).port)),
  );
  h.routes = [
    route(NOTES, `127.0.0.1:${up}`),
    route('other.apps.example.com', `127.0.0.1:${up}`),
    route('raw.apps.example.com', `127.0.0.1:${rawPort}`),
    route('small.apps.example.com', `127.0.0.1:${up}`, { maxUploadMb: 1 }),
    route('dead.apps.example.com', '127.0.0.1:1'),
    route(OPEN, `127.0.0.1:${up}`, { allow: { anyone: true } }),
  ];
  await getDb().run(
    `INSERT OR IGNORE INTO users (id, kind, display_name, created_at) VALUES (?, 'webchat', 'Alice', ?)`,
    alice.userId,
    new Date().toISOString(),
  );
  nc = http.createServer((req, res) => {
    void (async () => (await handleAppPath(req, res)) || (await handleAppEntry(req, res)))()
      .then((handled) => handled || res.writeHead(418).end())
      .catch(() => res.writeHead(500).end());
  });
  nc.on('upgrade', (req, sock, head) => void handleAppSocket(req, sock, head).then((ok) => ok || sock.destroy()));
  const wss = new WebSocketServer({ server: upstream });
  wss.on('headers', (hs) => hs.push('Set-Cookie: ws=1; Path=/'));
  wss.on('connection', (ws, req) => {
    wsSeen = req;
    ws.on('message', (m) => ws.send(`echo:${m}`));
  });
  ncPort = await new Promise<number>((r) => nc.listen(0, '127.0.0.1', () => r((nc.address() as AddressInfo).port)));
});
afterAll(() => [upstream, nc, raw].forEach((s) => s.close()));
beforeEach(async () => {
  await getDb().run('DELETE FROM webchat_app_signouts');
  __resetAppTokenForTest(Buffer.alloc(32, 7));
  __resetJarsForTest();
  vi.stubEnv('WEBCHAT_APP_PATHS', '1');
  vi.stubEnv('WEBCHAT_APP_PATHS_EDGE_COOKIES', '');
  vi.stubEnv('WEBCHAT_ALLOWED_HOSTS', 'nc.example');
  h.auth = { ok: true, ...alice };
  h.owner = true;
  seen = null;
  wsSeen = null;
});

const req = (path: string, headers: Record<string, string> = {}, method = 'GET', body?: string) =>
  new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve) => {
    const r = http.request({ host: '127.0.0.1', port: ncPort, path, headers, method }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: b }));
    });
    r.end(body);
  });
const tokenFor = (host = NOTES, who = alice): string => mintAppToken(host, who);
/** The app's address in NanoClaw's page around it (app-bar.ts). */
const srcOf = (body: string): string => (/data-src="([^"]+)"/.exec(body)?.[1] ?? '').replace(/&amp;/g, '&');
const cspOf = (r: { headers: http.IncomingHttpHeaders }): string =>
  [r.headers['content-security-policy']].flat().join(', ');
const expectSandboxed = (r: { headers: http.IncomingHttpHeaders }): void => {
  const csp = cspOf(r);
  expect(csp).toContain(SANDBOX_CSP);
  expect(csp).not.toMatch(/allow-same-origin|allow-top-navigation/);
  expect(r.headers['referrer-policy']).toBe('no-referrer');
};

describe('app tokens', () => {
  it('verifies a token for its own route only, and refuses a tampered one', async () => {
    const t = tokenFor();
    const ok = await verifyAppToken(t, NOTES);
    expect(ok).toMatchObject({ ok: true, claims: { u: alice.userId, n: 'Alice', s: 'proxy-header', r: NOTES } });
    expect(await verifyAppToken(t, 'other.apps.example.com')).toEqual({ ok: false, reason: 'bad' });
    const flipped = `${t.slice(0, 20)}${t[20] === 'A' ? 'B' : 'A'}${t.slice(21)}`;
    expect(await verifyAppToken(flipped, NOTES)).toEqual({ ok: false, reason: 'bad' });
    expect(await verifyAppToken('short', NOTES)).toEqual({ ok: false, reason: 'bad' });
    // Another key (another install) cannot have minted it.
    __resetAppTokenForTest(Buffer.alloc(32, 9));
    expect(await verifyAppToken(t, NOTES)).toEqual({ ok: false, reason: 'bad' });
  });

  it('expires after its idle time, slides while used, and never outlives its cap from minting', async () => {
    const t0 = Date.parse('2026-12-15T10:00:00Z');
    const t = mintAppToken(NOTES, alice, t0);
    expect(await verifyAppToken(t, NOTES, t0 + TOKEN_IDLE_MS + 1)).toEqual({ ok: false, reason: 'expired' });
    const u = mintAppToken(NOTES, alice, t0);
    let now = t0;
    for (; now < t0 + TOKEN_MAX_MS - TOKEN_IDLE_MS; now += TOKEN_IDLE_MS - 60_000) {
      expect((await verifyAppToken(u, NOTES, now)).ok).toBe(true);
    }
    expect(await verifyAppToken(u, NOTES, t0 + TOKEN_MAX_MS + 1)).toEqual({ ok: false, reason: 'expired' });
    // Never renewed from itself: no flag, no fresh token.
    expect(await verifyAppToken(mintAppToken(NOTES, alice, t0), NOTES, t0 + TOKEN_IDLE_MS - 1)).not.toHaveProperty(
      'renew',
    );
  });

  it('ends when the person signs out of NanoClaw, and stays ended after a restart', async () => {
    const t0 = Date.now();
    const t = mintAppToken(NOTES, alice, t0 - 1000);
    await endAppTokensFor(alice.userId, t0);
    expect(await verifyAppToken(t, NOTES, t0 + 1)).toEqual({ ok: false, reason: 'expired' });
    // A restart forgets everything in memory; the sign-out is in the database.
    __resetAppTokenForTest(Buffer.alloc(32, 7));
    expect(await verifyAppToken(t, NOTES, t0 + 2)).toEqual({ ok: false, reason: 'expired' });
    const row = (await getDb().get(
      'SELECT signed_out_at FROM webchat_app_signouts WHERE user_id = ?',
      alice.userId,
    )) as {
      signed_out_at: number;
    };
    expect(row.signed_out_at).toBe(t0);
    // An earlier sign-out never moves it back.
    await endAppTokensFor(alice.userId, t0 - 5000);
    expect(await verifyAppToken(t, NOTES, t0 + 3)).toEqual({ ok: false, reason: 'expired' });
    expect((await verifyAppToken(mintAppToken(NOTES, alice, t0 + 10), NOTES, t0 + 20)).ok).toBe(true);
    // Bob is untouched.
    const bob = { ...alice, userId: 'webchat:bob@example.com' };
    expect((await verifyAppToken(mintAppToken(NOTES, bob, t0 - 1000), NOTES, t0 + 1)).ok).toBe(true);
  });

  it('does not show the person in the token', () => {
    expect(tokenFor()).not.toMatch(/alice/i);
    expect(Buffer.from(tokenFor(), 'base64url').toString('latin1')).not.toMatch(/alice/i);
  });

  it('sends a page load on an expired token back to /app-open/, never to a fresh token', async () => {
    const old = mintAppToken(NOTES, alice, Date.now() - TOKEN_IDLE_MS - 5_000);
    const r = await req(`/apps/notes/~${old}/page?x=1`, { 'Sec-Fetch-Mode': 'navigate' });
    expect(r.status).toBe(302);
    expect(r.headers.location).toBe('/app-open/notes/page?x=1');
    // A page load late in a live token's life is served as it is.
    const late = mintAppToken(NOTES, alice, Date.now() - TOKEN_IDLE_MS + 60_000);
    const s = await req(`/apps/notes/~${late}/page`, { 'Sec-Fetch-Mode': 'navigate' });
    expect(s.status).toBe(200);
  });
});

describe('path tricks', () => {
  it.each([
    '/apps/notes/~t/a%2Fb',
    '/apps/notes/~t/a%2fb',
    '/apps/notes/~t/a%5Cb',
    '/apps/notes/~t/%2E%2E/x',
    '/apps/notes/~t/a\\b',
    '/apps/notes/~t/../x',
    '/apps/notes/~t/./x',
    '/apps/notes/~t/a%00b',
  ])('refuses %s', (p) => expect(unsafeAppPath(p)).toBe(true));

  it('allows ordinary paths', () => {
    for (const p of ['/apps/notes/', '/apps/notes/~abc/x/y.js', '/apps/notes/~abc/a%20b', '/apps/notes/~abc/v1.2/x'])
      expect(unsafeAppPath(p)).toBe(false);
  });

  it('claims /ws/apps/ only for WebSockets: a plain request there is refused', async () => {
    for (const p of ['/ws/apps/notes/x', `/ws/apps/notes/~${tokenFor()}/`, '/ws/apps']) {
      const r = await req(p);
      expect(r.status, p).toBe(400);
      expect(seen).toBeNull();
    }
  });

  it('answers an encoded slash with 400, sandboxed', async () => {
    const r = await req(`/apps/notes/~${tokenFor()}/a%2F..%2F..%2Fapi`);
    expect(r.status).toBe(400);
    expectSandboxed(r);
    expect(seen).toBeNull();
  });
});

describe('redirects', () => {
  const ctx = {
    base: '/apps/notes/~TOK',
    name: 'notes',
    appHost: NOTES,
    ownHosts: ['nc.example', 'localhost'],
    requestPath: '/a/b',
  };
  it.each([
    ['/login', '/apps/notes/~TOK/login'],
    ['next', '/apps/notes/~TOK/a/next'],
    ['?q=1', '/apps/notes/~TOK/a/b?q=1'],
    [`http://${NOTES}/x?y=1#z`, '/apps/notes/~TOK/x?y=1#z'],
    ['https://nc.example/apps/notes/x', '/apps/notes/~TOK/x'],
    [`https://nc.example/apps/notes/~${'O'.repeat(48)}/x`, '/apps/notes/~TOK/x'],
    [`/apps/notes/~${'O'.repeat(48)}/y`, '/apps/notes/~TOK/y'],
    ['https://example.org/x', 'https://example.org/x'],
    ['%2F%2Fnc.example/api', '/apps/notes/~TOK/a/%2F%2Fnc.example/api'],
  ])('%s → %s', (loc, want) => expect(rewriteLocation(loc, ctx)).toBe(want));

  it.each([
    '//nc.example/api/auth/check',
    'https://nc.example/api/auth/check',
    'http://nc.example:3200/api',
    'https://NC.example/',
    'https://nc.example/apps/other/x',
    '/\\nc.example/api',
    '\\\\nc.example/api',
    'javascript:alert(1)',
    'data:text/html,x',
    'https://user:pw@example.org/',
    'http://localhost/api',
  ])('refuses %s', (loc) => expect(rewriteLocation(loc, ctx)).toBeNull());

  it('keeps the app’s redirects under its token, and refuses ones elsewhere on NanoClaw', async () => {
    const t = tokenFor();
    const own = await req(`/apps/notes/~${t}/go`);
    expect(own.status).toBe(302);
    expect(own.headers.location).toBe(`/apps/notes/~${t}/login`);
    expectSandboxed(own);
    expect((await req(`/apps/notes/~${t}/go-rel`)).headers.location).toBe(`/apps/notes/~${t}/next`);
    expect((await req(`/apps/notes/~${t}/go-own`)).headers.location).toBe(`/apps/notes/~${t}/home`);
    for (const p of ['go-nc', 'go-nc-abs', 'go-backslash']) {
      const r = await req(`/apps/notes/~${t}/${p}`, { Host: 'nc.example' });
      expect(r.status, p).toBe(502);
      expect(r.headers.location, p).toBeUndefined();
      expectSandboxed(r);
    }
    // Off NanoClaw's host: a page of ours that names it and links there, no redirect, no script.
    const out = await req(`/apps/notes/~${t}/go-out`);
    expect(out.status).toBe(200);
    expect(out.headers.location).toBeUndefined();
    expect(out.headers['content-type']).toMatch(/^text\/html/);
    expectSandboxed(out);
    expect(out.body).toContain('Leaving to <b>example.org</b>');
    expect(out.body).toContain('<a href="https://example.org/x" target="_blank" rel="noopener noreferrer">Open</a>');
    expect(out.body).not.toMatch(/<script|http-equiv|refresh/i);
    expect(leavingPage('https://e.example/"><script>x</script>')).not.toContain('"><script>');
  });

  it('a token-less prefix (X-Forwarded-Prefix) maps to the page’s own, in pages, sheets and the shim', () => {
    const base = '/apps/notes/~TOK';
    expect(rootPaths('<a href="/apps/notes/x">', base, NOTES, 'html')).toBe('<a href="/apps/notes/~TOK/x">');
    expect(rootPaths('<a href="/apps/notes/~TOK/x">', base, NOTES, 'html')).toBe('<a href="/apps/notes/~TOK/x">');
    expect(rootPaths('i{background:url(/apps/notes/a.png)}', base, NOTES, 'css')).toBe(
      'i{background:url(/apps/notes/~TOK/a.png)}',
    );
    expect(rootPaths('<a href="/apps/other/x">', base, NOTES, 'html')).toBe('<a href="/apps/other/x">');
    expect(rootPaths('<a href="/apps/notes/x">', '/apps/notes', NOTES, 'html')).toBe('<a href="/apps/notes/x">');
    expect(withShim('<head></head>', base)).toContain(`Q=${JSON.stringify('/apps/notes/')}`);
  });
});

describe('headers to the app', () => {
  it('passes only the allow list', () => {
    const out = allowedRequestHeaders({
      accept: 'text/html',
      'accept-language': 'en',
      'content-type': 'application/json',
      'content-length': '2',
      'user-agent': 'ua',
      range: 'bytes=0-1',
      'if-none-match': '"x"',
      'cache-control': 'no-cache',
      'x-requested-with': 'XMLHttpRequest',
      authorization: 'Bearer app-own',
      cookie: 'nanoclaw_session=mine; AppServiceAuthSession=x',
      'x-ms-client-principal-name': 'mallory',
      'x-ms-token-aad-id-token': 'tok',
      'x-arr-ssl': '1',
      'x-arr-log-id': '1',
      'client-ip': '1.2.3.4',
      'x-client-ip': '1.2.3.4',
      'x-forwarded-proto': 'http',
      'x-forwarded-for': '6.6.6.6',
      'x-forwarded-host': 'evil.example',
      'x-original-url': '/api',
      'x-nanoclaw-user': 'root',
      'x-webchat-csrf': '1',
      origin: 'null',
      referer: 'https://nc.example/apps/notes/~tok/',
      'sec-websocket-key': 'k',
    });
    expect(Object.keys(out).sort()).toEqual(
      [
        'accept',
        'accept-language',
        'authorization',
        'cache-control',
        'content-length',
        'content-type',
        'if-none-match',
        'range',
        'user-agent',
        'x-requested-with',
      ].sort(),
    );
    expect(Object.keys(allowedRequestHeaders({ 'sec-websocket-key': 'k', cookie: 'c' }, { socket: true }))).toEqual([
      'sec-websocket-key',
    ]);
  });

  it('forwards with NanoClaw’s own X-Forwarded-*, identity and the jar’s cookies only', async () => {
    const t = tokenFor();
    const r = await req(`/apps/notes/~${t}/page?x=1`, {
      Accept: 'text/html',
      Cookie: 'nanoclaw_session=mine',
      'X-MS-CLIENT-PRINCIPAL-NAME': 'mallory',
      'X-Forwarded-Proto': 'http',
      'X-Forwarded-For': '6.6.6.6',
      'X-Forwarded-Host': 'evil.example',
      'X-NanoClaw-User': 'root',
      Origin: 'null',
      Referer: `http://nc.example/apps/notes/~${t}/`,
    });
    expect(r.status).toBe(200);
    expect(seen!.url).toBe('/page?x=1');
    const sh = seen!.headers;
    expect(sh.host).toBe(NOTES);
    expect(sh.cookie).toBeUndefined();
    expect(sh['x-ms-client-principal-name']).toBeUndefined();
    expect(sh.origin).toBeUndefined();
    expect(sh.referer).toBeUndefined();
    expect(sh['x-forwarded-proto']).toBe('http');
    expect(sh['x-forwarded-for']).toBe('127.0.0.1');
    expect(sh['x-forwarded-host']).not.toBe('evil.example');
    // Never the token.
    expect(sh['x-forwarded-prefix']).toBe('/apps/notes');
    expect(sh['x-nanoclaw-user']).toBe('alice@example.com');
    expect(sh['x-nanoclaw-identity']).toBe('signed');
  });
});

describe('responses', () => {
  it('sandboxes every response type, the app’s and NanoClaw’s own', async () => {
    const t = tokenFor();
    const html = await req(`/apps/notes/~${t}/`, { Accept: 'text/html' });
    const json = await req(`/apps/notes/~${t}/data.json`, { Origin: 'null' });
    const css = await req(`/apps/notes/~${t}/style.css`);
    const redirect = await req(`/apps/notes/~${t}/go`);
    const unknown = await req('/apps/nosuch/');
    const noToken = await req('/apps/notes/x');
    const badToken = await req(`/apps/notes/~${'A'.repeat(60)}/data.json`);
    const head = await req(`/apps/notes/~${t}/`, {}, 'HEAD');
    for (const [n, r] of Object.entries({ html, json, css, redirect, unknown, noToken, badToken, head })) {
      expect(cspOf(r), n).toContain(SANDBOX_CSP);
      expectSandboxed(r);
      expect(r.headers['x-content-type-options'], n).toBe('nosniff');
      expect(r.headers['set-cookie'], n).toBeUndefined();
    }
    // The app's own policy stays alongside ours; its CORS and service-worker headers do not.
    expect(cspOf(html)).toContain("default-src 'self'");
    expect(html.headers['service-worker-allowed']).toBeUndefined();
    expect(json.headers['access-control-allow-origin']).toBe('null');
    expect(css.headers['access-control-allow-origin']).toBeUndefined();
    expect(badToken.status).toBe(401);
  });

  it('maps root paths into the token prefix and adds the page shim (no relay)', async () => {
    const t = tokenFor();
    const r = await req(`/apps/notes/~${t}/`, { Accept: 'text/html' });
    expect(r.body).toContain(`href="/apps/notes/~${t}/node/1"`);
    expect(r.body).toContain(JSON.stringify(`/apps/notes/~${t}/`));
    // Under the bar: where it is goes up; its writes don't.
    expect(r.body).toContain("nc:'at'");
    expect(r.body).not.toMatch(/nc:'save'|__nc_m/);
    // Credentials only in the edge-cookies mode.
    expect(r.body).toContain(',C=false;');
    expect(r.headers['cache-control']).toBe('no-store');
    const css = await req(`/apps/notes/~${t}/style.css`);
    expect(css.body).toBe(`body{background:url(/apps/notes/~${t}/img/a.png)}`);
    expect(rootPaths('<a href="//cdn.example/x">', '/b', NOTES, 'html')).toBe('<a href="//cdn.example/x">');
    expect(withShim('<p>no head</p>', '/b').startsWith('<script>')).toBe(true);
  });
});

describe('response headers', () => {
  it('passes only the allow list, and never lets a cache share an answer', async () => {
    const r = await req(`/apps/notes/~${tokenFor()}/headers`);
    expect(r.status).toBe(200);
    for (const h of [
      'nel',
      'report-to',
      'reporting-endpoints',
      'x-accel-redirect',
      'accept-ch',
      'set-login',
      'refresh',
      'clear-site-data',
      'x-custom',
      'set-cookie',
      'www-authenticate',
    ])
      expect(r.headers[h], h).toBeUndefined();
    expect(r.headers['cache-control']).toBe('private, max-age=60');
    expect(r.headers.etag).toBe('"e1"');
    expect(r.headers['content-type']).toBe('application/json');
    // Framed by NanoClaw's own page only.
    expect(r.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(cspOf(r)).toContain("frame-ancestors 'self'");
    for (const k of ['Content-Type', 'vary', 'content-range']) expect(keptResponseHeader(k)).toBe(true);
    for (const k of ['x-accel-buffering', 'link', 'server-timing', 'nel', 'WWW-Authenticate'])
      expect(keptResponseHeader(k)).toBe(false);
    // No Cache-Control from the app: kept nowhere.
    const plain = await req(`/apps/notes/~${tokenFor()}/data.json`);
    expect(plain.headers['cache-control']).toBe('private, no-store');
  });

  it('rewrites a 1 MB adversarial page in linear time', () => {
    const MB = 1024 * 1024;
    const once = (b: string): number => {
      const t0 = performance.now();
      withShim(rootPaths(b, '/apps/notes/~t', NOTES, 'html'), '/apps/notes/~t');
      rootPaths(b, '/apps/notes/~t', NOTES, 'css');
      return performance.now() - t0;
    };
    // Best of two: a garbage collection or a busy test runner is not the
    // pattern's cost (backtracking was seconds, every run).
    const time = (b: string): number => Math.min(once(b), once(b));
    once('<head url( href="/x" srcset="/a 1x">'.repeat(2000)); // compile and warm the patterns
    // Openings that never close: the patterns that backtracked (2.7 s for 16k
    // `url(`, 5 s for 32k `<head`) now give up at the next delimiter.
    for (const unit of ['url(', 'url(a', '<head', ' href=', ' href="\'', ' srcset=\'"', ' ']) {
      const b = unit.repeat(Math.floor(MB / unit.length));
      expect(time(b), JSON.stringify(unit)).toBeLessThan(100);
    }
    for (const b of [`url(${'a'.repeat(MB - 8)}`, `<a href="${'a'.repeat(MB - 16)}`, `<head ${'a'.repeat(MB - 8)}`])
      expect(time(b), b.slice(0, 8)).toBeLessThan(100);
    // A page that is nothing but links is real work, one rewrite per link:
    // it must grow in step with its size (4x the bytes, well under 16x the time).
    for (const unit of [' href="', ' href=/', ' srcset="']) {
      const small = unit.repeat(Math.floor(MB / 4 / unit.length));
      const big = unit.repeat(Math.floor(MB / unit.length));
      const ts = Math.max(time(small), 20);
      expect(time(big), unit).toBeLessThan(ts * 10);
    }
    // Ordinary pages are still rewritten.
    expect(
      rootPaths(
        `<link href='/a.css'><img srcset="/x.png 1x, /y.png 2x"><div style="background:url( '/i.png' )">`,
        '/b',
        NOTES,
        'html',
      ),
    ).toBe(`<link href='/b/a.css'><img srcset="/b/x.png 1x, /b/y.png 2x"><div style="background:url('/b/i.png')">`);
    expect(withShim('<html><head lang="en"><title>', '/b')).toMatch(/^<html><head lang="en"><script>/);
  });

  it('refuses a page or style sheet too large to rewrite (502), never passes it on unrewritten', async () => {
    expect(MAX_REWRITE_BYTES).toBe(1024 * 1024);
    const t = tokenFor();
    const big = await req(`/apps/notes/~${t}/big`, { Accept: 'text/html' });
    expect(big.status).toBe(502);
    expect(big.body).not.toContain('aaaa');
    expectSandboxed(big);
    const declared = await req(`/apps/notes/~${t}/big-declared`);
    expect(declared.status).toBe(502);
  });
});

describe('rewrite limits', () => {
  it('stops a rewrite that would grow past its limit, before it is built', () => {
    const base = `/apps/notes/~${'A'.repeat(1400)}`;
    const page = ' src=/'.repeat(Math.floor(MAX_REWRITE_BYTES / 6));
    const before = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    expect(() => rootPaths(page, base, NOTES, 'html', MAX_REWRITTEN_BYTES)).toThrow(RewriteTooLarge);
    expect(performance.now() - t0).toBeLessThan(500);
    // Unbounded, this page would have become about 240 MB.
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(64 * 1024 * 1024);
    expect(rootPaths(' src=/a', '/b', NOTES, 'html', 100)).toBe(' src=/b/a');
  });

  it('refuses a page whose rewrite grows past twice the cap (502)', async () => {
    const r = await req(`/apps/notes/~${tokenFor()}/links`, { Accept: 'text/html' });
    expect(r.status).toBe(502);
    expect(r.body.length).toBeLessThan(1000);
  });

  it('holds buffered rewrites to a few at once, per person and app and in all', async () => {
    __setTimingForTest({ rewriteWaitMs: 150 });
    try {
      const a1 = await takeRewriteSlot('a');
      const a2 = await takeRewriteSlot('a');
      expect(a1 && a2).toBeTruthy();
      // A third for the same caller waits, then is refused.
      expect(await takeRewriteSlot('a')).toBeNull();
      // A waiting one gets the next free slot.
      const waiting = takeRewriteSlot('a');
      expect(__rewriteSlotsForTest().waiting).toBe(1);
      a1!();
      a1!(); // twice is once
      const a3 = await waiting;
      expect(a3).toBeTruthy();
      const others = await Promise.all(Array.from({ length: MAX_REWRITES - 2 }, (_, i) => takeRewriteSlot(`k${i}`)));
      expect(others.every(Boolean)).toBe(true);
      expect(__rewriteSlotsForTest().now).toBe(MAX_REWRITES);
      expect(await takeRewriteSlot('z')).toBeNull();
      [a2, a3, ...others].forEach((f) => f!());
      expect(__rewriteSlotsForTest()).toEqual({ now: 0, waiting: 0 });
    } finally {
      __setTimingForTest();
    }
  });

  it('answers 503 with Retry-After when the person’s slots are full, and 504 past the deadline', async () => {
    __setTimingForTest({ rewriteWaitMs: 200, rewriteDeadlineMs: 600 });
    try {
      const t = tokenFor();
      const slow = [1, 2].map(() => req(`/apps/notes/~${t}/trickle`, { Accept: 'text/html' }));
      await new Promise((r) => setTimeout(r, 100));
      const busy = await req(`/apps/notes/~${t}/`, { Accept: 'text/html' });
      expect(busy.status).toBe(503);
      expect(busy.headers['retry-after']).toBe('2');
      for (const r of await Promise.all(slow)) expect(r.status).toBe(504);
      expect(__rewriteSlotsForTest()).toEqual({ now: 0, waiting: 0 });
      expect((await req(`/apps/notes/~${t}/`, { Accept: 'text/html' })).status).toBe(200);
    } finally {
      __setTimingForTest();
    }
  });
});

describe('the upload limit', () => {
  it('refuses a body past the route’s maxUploadMb, declared or streamed (413)', async () => {
    const t = mintAppToken('small.apps.example.com', alice);
    const MB = 1024 * 1024;
    const ok = await req(`/apps/small/~${t}/upload`, { 'Content-Type': 'text/plain' }, 'POST', 'x'.repeat(1000));
    expect(ok.body).toBe('got 1000');
    const declared = await req(
      `/apps/small/~${t}/upload`,
      { 'Content-Type': 'text/plain', 'Content-Length': String(2 * MB) },
      'POST',
    );
    expect(declared.status).toBe(413);
    const streamed = await new Promise<number>((resolve) => {
      const r = http.request(
        {
          host: '127.0.0.1',
          port: ncPort,
          path: `/apps/small/~${t}/upload`,
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
        },
        (res) => (res.resume(), resolve(res.statusCode!)),
      );
      r.on('error', () => resolve(0));
      const chunk = Buffer.alloc(256 * 1024, 'x');
      let n = 0;
      const more = (): void => {
        while (n < 12 && r.write(chunk)) n++;
        if (n < 12) r.once('drain', () => (n++, more()));
        else r.end();
      };
      more();
    });
    expect(streamed).toBe(413);
  });
});

describe('idle tracking', () => {
  it('one person minting many tokens pushes out only their own', async () => {
    const bob = { ...alice, userId: 'webchat:bob@example.com' };
    expect((await verifyAppToken(tokenFor(NOTES, bob), NOTES)).ok).toBe(true);
    const t0 = Date.now();
    for (let i = 0; i < 300; i++) await verifyAppToken(mintAppToken(NOTES, alice, t0 + i), NOTES, t0 + i);
    expect(__trackedForTest().of(alice.userId)).toBe(200);
    expect(__trackedForTest().of(bob.userId)).toBe(1);
  });
});

describe('a sleeping app', () => {
  afterEach(() => __resetWorkloadTunnelsForTest());

  it('answers a page load with a self-reloading "Starting…", and a fetch with a plain 503', async () => {
    let asked = 0;
    registerWorkloadWaking(async () => (asked++, 'Starting…'));
    const t = tokenFor();
    const page = await req(`/apps/notes/~${t}/board?a=1`, { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate' });
    expect(page.status).toBe(503);
    expect(page.headers['retry-after']).toBe('3');
    expect(page.headers['cache-control']).toBe('no-store');
    expectSandboxed(page);
    expect(page.body).toContain('Starting…');
    expect(page.body).toMatch(
      new RegExp(`http-equiv="refresh" content="3;url=/apps/notes/~${t}/board\\?a=1&amp;nc-start=\\d+"`),
    );
    expect(page.body).not.toMatch(/<script/);
    const api = await req(`/apps/notes/~${t}/data.json`, { Origin: 'null' });
    expect(api.status).toBe(503);
    expect(api.body).toBe('Starting…\n');
    expect(api.headers['retry-after']).toBe('3');
    expect(seen).toBeNull();
    expect(asked).toBe(2);
  });

  it('keeps its first time across reloads, then says it is not answering', () => {
    const now = 1_000_000_000_000;
    expect(startingPage('/apps/x/~t/', `?nc-start=${now - 1000}`, now)).toContain(`nc-start=${now - 1000}`);
    const late = startingPage('/apps/x/~t/p', `?b=2&nc-start=${now - 121_000}`, now);
    expect(late).toContain('Still not answering.');
    expect(late).toContain('<a href="/apps/x/~t/p?b=2">Reload</a>');
    expect(late).not.toContain('refresh');
    // A forged time from the future or far past starts the count again.
    expect(startingPage('/a/', `?nc-start=${now + 5000}`, now)).toContain(`nc-start=${now}`);
    expect(stripStartParam('?nc-start=5')).toBe('');
    expect(stripStartParam('?a=1&nc-start=5&b=2')).toBe('?a=1&b=2');
    expect(stripStartParam('?xnc-start=5')).toBe('?xnc-start=5');
  });

  it('shows how far the wake is, and says a started app that stays silent is not answering', async () => {
    registerWorkloadWaking(async () => 'Starting… · services 1 of 2 · 4 s');
    const page = await req(`/apps/notes/~${tokenFor()}/`, { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate' });
    expect(page.body).toContain('Starting… · services 1 of 2 · 4 s');
    const now = 1_000_000_000_000;
    const late = startingPage('/a/', `?nc-start=${now - 121_000}`, now, 'Starting… · waiting for the app · 121 s');
    expect(late).toContain('Started, but the app is not answering.');
    expect(startingPage('/a/', '', now, '<b>x</b>')).toContain('&lt;b&gt;x&lt;/b&gt;');
  });

  it('never passes its own parameter to the app', async () => {
    await req(`/apps/notes/~${tokenFor()}/x?a=1&nc-start=123`, { Accept: 'text/html' });
    expect(seen!.url).toBe('/x?a=1');
  });

  it('says a failed wake (no room) plainly, without reloading or dialling the app', async () => {
    registerWorkloadDown(async () => true);
    const t = tokenFor();
    const page = await req(`/apps/notes/~${t}/`, { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate' });
    expect([page.status, page.headers['retry-after']]).toEqual([503, '300']);
    expect(page.body).toContain('This app could not start. Try again in a few minutes.');
    expect(page.body).not.toMatch(/refresh|<script/);
    const api = await req(`/apps/notes/~${t}/data.json`, { Origin: 'null' });
    expect([api.status, api.body]).toEqual([503, 'Could not start.\n']);
    expect(seen).toBeNull();
  });

  it('says why a wake failed when it is known, with a reload link', async () => {
    registerWorkloadDown(async () => 'Not enough memory to start this app right now.');
    const page = await req(`/apps/notes/~${tokenFor()}/board?a=1`, {
      Accept: 'text/html',
      'Sec-Fetch-Mode': 'navigate',
    });
    expect(page.status).toBe(503);
    expect(page.body).toContain('Not enough memory to start this app right now. Try again in a few minutes.');
    expect(page.body).toMatch(/<a href="\/apps\/notes\/~[^"]+\/board\?a=1">Reload<\/a>/);
    expect(page.body).not.toMatch(/refresh|<script/);
  });

  it('reads a refused connection just after a wake as starting; a dead app keeps its error', async () => {
    const t = mintAppToken('dead.apps.example.com', alice);
    const dead = await req(`/apps/dead/~${t}/`, { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate' });
    expect(dead.status).toBe(502);
    expect(dead.body).toContain('not answering');
    registerWorkloadStarting(async () => 'Starting… · waiting for the app · 9 s');
    const woke = await req(`/apps/dead/~${t}/`, { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate' });
    expect(woke.status).toBe(503);
    expect(woke.body).toContain('Starting… · waiting for the app · 9 s');
  });
});

describe('edge cookies (WEBCHAT_APP_PATHS_EDGE_COOKIES)', () => {
  it('asks with credentials wherever the page fetches in CORS mode', () => {
    expect(credentialed('<script type="module" crossorigin src="/a.js"></script>')).toBe(
      '<script type="module" crossorigin="use-credentials" src="/a.js"></script>',
    );
    expect(credentialed('<script type=module src="/a.js">')).toBe(
      '<script type=module src="/a.js" crossorigin="use-credentials">',
    );
    expect(credentialed('<link rel="modulepreload" href="/b.js"/>')).toBe(
      '<link rel="modulepreload" href="/b.js" crossorigin="use-credentials"/>',
    );
    expect(credentialed(`<link rel=stylesheet crossorigin='anonymous' href="/c.css">`)).toBe(
      '<link rel=stylesheet crossorigin="use-credentials" href="/c.css">',
    );
    expect(credentialed('<img crossorigin=anonymous src="/i.png"><video crossorigin="" src="/v.mp4">')).toBe(
      '<img crossorigin="use-credentials" src="/i.png"><video crossorigin="use-credentials" src="/v.mp4">',
    );
    // Left alone: no-cors fetches (they send cookies already), other tags, text.
    for (const same of [
      '<script src="/a.js"></script>',
      '<img src="/i.png">',
      '<a href="/x" data-crossorigin="1">',
      'crossorigin',
    ])
      expect(credentialed(same)).toBe(same);
    // Linear on a page of unclosed tags.
    const t0 = performance.now();
    credentialed('<script crossorigin'.repeat(60_000));
    expect(performance.now() - t0).toBeLessThan(200);
  });

  it('is off by default: path 1 unchanged', async () => {
    expect(sandboxCsp()).toBe(SANDBOX_CSP);
    const r = await req(`/apps/notes/~${tokenFor()}/spa`, { Accept: 'text/html' });
    expect(r.body).toContain('<script type="module" crossorigin src="/apps/notes/~');
    expect(r.body).toContain(',C=false;');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    expect(cspOf(r)).not.toContain('allow-same-site-none-cookies');
  });

  it('when on: the sandbox sends SameSite=None cookies, the page asks with credentials, writes carry the origin', async () => {
    vi.stubEnv('WEBCHAT_APP_PATHS_EDGE_COOKIES', '1');
    const t = tokenFor();
    const r = await req(`/apps/notes/~${t}/spa`, {
      Accept: 'text/html',
      Cookie: 'AppServiceAuthSession=x; nanoclaw_session=y',
    });
    expect(r.status).toBe(200);
    expect(cspOf(r)).toContain('allow-modals allow-same-site-none-cookies;');
    expect(cspOf(r)).not.toMatch(/allow-same-origin|allow-top-navigation/);
    expect(r.headers['referrer-policy']).toBe('strict-origin');
    expect(r.body).toContain(
      `<script type="module" crossorigin="use-credentials" src="/apps/notes/~${t}/assets/index.js">`,
    );
    expect(r.body).toContain(
      `<link rel="stylesheet" crossorigin="use-credentials" href="/apps/notes/~${t}/assets/index.css">`,
    );
    expect(r.body).toContain(',C=true;');
    // Cookies never reach the app.
    expect(seen!.headers.cookie).toBeUndefined();
    // Every credentialed answer allows credentials for the opaque origin, preflights included.
    const get = await req(`/apps/notes/~${t}/data.json`, { Origin: 'null' });
    expect(get.headers['access-control-allow-origin']).toBe('null');
    expect(get.headers['access-control-allow-credentials']).toBe('true');
    const pre = await req(
      `/apps/notes/~${t}/data.json`,
      { Origin: 'null', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
      'OPTIONS',
    );
    expect(pre.status).toBe(204);
    expect(pre.headers['access-control-allow-credentials']).toBe('true');
    expect(pre.headers['access-control-allow-origin']).toBe('null');
    const denied = await req(`/apps/notes/~${'A'.repeat(60)}/data.json`, { Origin: 'null' });
    expect(denied.status).toBe(401);
    expect(denied.headers['access-control-allow-credentials']).toBe('true');
  });
});

describe('the cookie jar', () => {
  it('unwraps a write envelope when on: the app sees the real request and never __nc', async () => {
    const t = tokenFor();
    const nc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const simple = { Origin: 'null', 'Content-Type': 'text/plain;charset=UTF-8' };
    // Off (path 1): nothing is unwrapped.
    const off = JSON.parse(
      (await req(`/apps/notes/~${t}/echo?__nc=${nc({ m: 'PUT' })}`, simple, 'POST', '{}')).body,
    ) as Record<string, string>;
    expect(off.method).toBe('POST');
    vi.stubEnv('WEBCHAT_APP_PATHS_EDGE_COOKIES', '1');
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const env = nc({ m, h: { 'content-type': 'application/json', authorization: 'Bearer a1' } });
      const r = await req(`/apps/notes/~${t}/echo?a=1&__nc=${env}&b=2`, simple, 'POST', '{"x":1}');
      expect(r.status).toBe(200);
      expect(JSON.parse(r.body)).toEqual({
        method: m,
        url: '/echo?a=1&b=2',
        type: 'application/json',
        auth: 'Bearer a1',
        body: '{"x":1}',
      });
      expect(r.headers['access-control-allow-origin']).toBe('null');
    }
    const get = JSON.parse(
      (await req(`/apps/notes/~${t}/echo?__nc=${nc({ m: 'GET', h: { authorization: 'B' } })}`, { Origin: 'null' }))
        .body,
    );
    expect(get).toMatchObject({ method: 'GET', url: '/echo', auth: 'B' });
    seen = null;
    const bad = await req(`/apps/notes/~${t}/echo?__nc=${nc({ m: 'PUT', h: { cookie: 'x' } })}`, simple, 'POST', '{}');
    expect(bad.status).toBe(400);
    expect(seen).toBeNull();
  });

  it('puts the app’s own fonts into its style sheets when on, and not in path 1', async () => {
    const t = tokenFor();
    const off = await req(`/apps/notes/~${t}/fonts.css`);
    expect(off.body).toContain(`url(/apps/notes/~${t}/assets/i.woff2)`);
    vi.stubEnv('WEBCHAT_APP_PATHS_EDGE_COOKIES', '1');
    const on = await req(`/apps/notes/~${t}/fonts.css`);
    expect(on.status).toBe(200);
    expect(on.body).toBe(
      `@font-face{src:url(data:font/woff2;base64,${Buffer.from('W2').toString('base64')}) format("woff2")}i{background:url(/apps/notes/~${t}/img/a.png)}`,
    );
    expect(Number(on.headers['content-length'])).toBe(Buffer.byteLength(on.body));
  });

  it('keeps the app’s cookies on NanoClaw’s side, per person and app', async () => {
    const t = tokenFor();
    const login = await req(`/apps/notes/~${t}/login`);
    expect(login.headers['set-cookie']).toBeUndefined();
    await req(`/apps/notes/~${t}/app/page`, { Cookie: 'nanoclaw_session=mine' });
    expect(seen!.headers.cookie).toBe('pref=a; sid=s1');
    await req(`/apps/notes/~${t}/elsewhere`);
    expect(seen!.headers.cookie).toBe('sid=s1');
    // Bob, and another app, start empty.
    await req(`/apps/notes/~${tokenFor(NOTES, { ...alice, userId: 'webchat:bob@example.com' })}/app/page`);
    expect(seen!.headers.cookie).toBeUndefined();
    await req(`/apps/other/~${tokenFor('other.apps.example.com')}/app/page`);
    expect(seen!.headers.cookie).toBeUndefined();
  });

  it('honours Path, Max-Age and Expires, ignores Domain, and caps its size', () => {
    const now = Date.parse('2026-12-15T10:00:00Z');
    storeCookies(
      'r',
      'u',
      ['a=1; Domain=evil.example; Path=/x', 'b=2; Max-Age=60', 'c=3; Expires=Mon, 14 Dec 2026 00:00:00 GMT'],
      '/x/y',
      now,
    );
    expect(cookieHeader('r', 'u', '/x/z', now)).toBe('a=1; b=2');
    expect(cookieHeader('r', 'u', '/xy', now)).toBeNull(); // b's default path is /x too
    expect(cookieHeader('r', 'u', '/x/z', now + 61_000)).toBe('a=1');
    storeCookies('r', 'u', 'a=gone; Path=/x; Max-Age=0', '/', now);
    expect(cookieHeader('r', 'u', '/x', now)).toBe('b=2');
    storeCookies('r', 'u', ['bad name=1', 'ok=1\u0001', `big=${'x'.repeat(5000)}`], '/', now);
    expect(cookieHeader('r', 'u', '/x', now)).toBe('b=2');
    storeCookies(
      'r',
      'u',
      Array.from({ length: 80 }, (_, i) => `k${i}=v; Path=/`),
      '/',
      now,
    );
    expect(cookieHeader('r', 'u', '/', now)!.split('; ')).toHaveLength(50);
  });

  it('is cleared with its route and when the person signs out', () => {
    storeCookies('r1', 'u1', 'a=1; Path=/', '/');
    storeCookies('r2', 'u1', 'a=1; Path=/', '/');
    storeCookies('r1', 'u2', 'a=1; Path=/', '/');
    clearJarsForRoute('r1');
    expect(cookieHeader('r1', 'u2', '/')).toBeNull();
    expect(cookieHeader('r2', 'u1', '/')).toBe('a=1');
    clearJarsForUser('u1');
    expect(cookieHeader('r2', 'u1', '/')).toBeNull();
  });
});

describe('the way in', () => {
  it('sends a token-less address to the signed-in entry, which mints a token for that page', async () => {
    const first = await req('/apps/notes/notes?x=1', { Accept: 'text/html', 'X-MS-CLIENT-PRINCIPAL-NAME': 'bob' });
    expect(first.status).toBe(302);
    expect(first.headers.location).toBe('/app-open/notes/notes?x=1');
    expectSandboxed(first);
    const entry = await req('/app-open/notes/notes?x=1', {
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Site': 'same-origin',
    });
    // NanoClaw's page, the app framed under its bar: the token is in the frame's address only.
    expect(entry.status).toBe(200);
    expect(entry.headers.location).toBeUndefined();
    const loc = srcOf(entry.body);
    const m = /^\/apps\/notes\/~([A-Za-z0-9_-]+)\/notes\?x=1$/.exec(loc);
    expect(m).not.toBeNull();
    expect(await verifyAppToken(m![1], NOTES)).toMatchObject({ ok: true, claims: { u: alice.userId } });
    // The way in is never framed.
    expect(entry.headers['x-frame-options']).toBe('DENY');
    expect(String(entry.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
    expect((await req(loc, { Accept: 'text/html', 'Sec-Fetch-Dest': 'iframe' })).status).toBe(200);
  });

  it('lands a link from another site on the app’s front page', async () => {
    const r = await req('/app-open/notes/admin/delete?id=1', {
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Site': 'cross-site',
    });
    expect(srcOf(r.body)).toMatch(/^\/apps\/notes\/~[A-Za-z0-9_-]+\/$/);
  });

  it('frames the app in both relay modes; a corner tag, no switch, no script for writes without the relay', async () => {
    const nav = { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', Accept: 'text/html' };
    const r = await req('/app-open/notes/', nav);
    expect(r.status).toBe(200);
    expect(r.body).toContain('<header class="tag"');
    expect(r.body).toContain('<a href="/" title="Back to NanoClaw">notes · NanoClaw</a></header>');
    expect(r.body).not.toMatch(/role="switch"|<dialog|data-token|~sandbox|class="st"/);
    expect(r.body).toContain(FRAME_JS);
    expect(r.body).not.toContain(WRAPPER_JS);
    expect(cspOf(r)).toContain("connect-src 'none'");
    const frame = /<iframe[^>]*>/.exec(r.body)![0];
    expect(frame).toContain('sandbox="allow-scripts');
    expect(frame).not.toMatch(/allow-same-origin|allow-top-navigation/);
  });

  it('sends a page of the app loaded on its own back under the bar, so its token leaves the address bar', async () => {
    const t = tokenFor();
    const own = { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
    const top = await req(`/apps/notes/~${t}/board?x=1`, own);
    expect(top.status).toBe(302);
    expect(top.headers.location).toBe('/app-open/notes/board?x=1');
    // In the bar's frame, or a browser that doesn't say: the page itself.
    expect((await req(`/apps/notes/~${t}/board`, { ...own, 'Sec-Fetch-Dest': 'iframe' })).status).toBe(200);
    expect((await req(`/apps/notes/~${t}/board`, { Accept: 'text/html' })).status).toBe(200);
    // A file is served as it is.
    expect((await req(`/apps/notes/~${t}/data.json`, own)).status).toBe(200);
  });

  it('cuts every entry page off from its opener: noopener-allow-popups where known, else same-origin', async () => {
    const nav = { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate' };
    const chrome = (v: number) =>
      `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36`;
    const cases: Array<[Record<string, string>, string]> = [
      [{ 'User-Agent': chrome(140) }, 'noopener-allow-popups'],
      [{ 'Sec-CH-UA': '"Chromium";v="134", "Not:A-Brand";v="24"', 'User-Agent': chrome(134) }, 'noopener-allow-popups'],
      [{ 'User-Agent': chrome(120) }, 'same-origin'],
      [{ 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0' }, 'same-origin'],
      [
        {
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
        },
        'same-origin',
      ],
      [
        { 'User-Agent': 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 CriOS/140.0 Mobile/15E148 Safari/604.1' },
        'same-origin',
      ],
      [{}, 'same-origin'],
    ];
    for (const [ua, want] of cases) {
      const r = await req('/app-open/notes/', { ...nav, ...ua });
      expect(r.headers['cross-origin-opener-policy'], JSON.stringify(ua)).toBe(want);
    }
    expect(coopFor({ headers: { 'user-agent': chrome(200) } } as never)).toBe(COOP_NO_OPENER);
    expect(COOP_FALLBACK).toBe('same-origin');
  });

  it('mints only for a page load, a signed-in person on the allow list, and a known app', async () => {
    expect((await req('/app-open/notes/', { 'Sec-Fetch-Dest': 'iframe' })).status).toBe(403);
    expect((await req('/app-open/notes/', { 'Sec-Fetch-Dest': 'empty' })).status).toBe(403);
    expect((await req('/app-open/notes/', { Origin: 'null' })).status).toBe(403);
    expect((await req('/app-open/notes/', {}, 'POST')).status).toBe(405);
    expect((await req('/app-open/nosuch/')).status).toBe(404);
    h.auth = { ok: false, reason: 'no' };
    const out = await req('/app-open/notes/x');
    expect(out.status).toBe(302);
    expect(out.headers.location).toBe('/auth/oidc/login?next=%2Fapp-open%2Fnotes%2Fx');
    h.auth = { ok: true, userId: 'webchat:owner', displayName: 'operator', source: 'bearer' };
    expect((await req('/app-open/notes/')).status).toBe(302);
    expect(String((await req('/app-open/notes/')).headers.location)).toMatch(/^\/auth\/oidc\/login/);
    h.auth = { ok: true, ...alice };
    h.owner = false;
    expect((await req('/app-open/notes/')).status).toBe(403);
  });

  it('checks the allow list on every request, not only at entry', async () => {
    const t = tokenFor();
    expect((await req(`/apps/notes/~${t}/data.json`)).status).toBe(200);
    h.owner = false;
    expect((await req(`/apps/notes/~${t}/data.json`)).status).toBe(403);
    h.routes = [...h.routes];
    (h.routes[0] as GatewayRoute).allow = { users: [alice.userId] };
    expect((await req(`/apps/notes/~${t}/data.json`)).status).toBe(200);
    (h.routes[0] as GatewayRoute).allow = {};
  });

  it('refuses another app’s token, sends a stale page load back to the entry, and answers preflights for a token only', async () => {
    const other = tokenFor('other.apps.example.com');
    expect((await req(`/apps/notes/~${other}/data.json`)).status).toBe(401);
    const nav = await req(`/apps/notes/~${other}/page`, { 'Sec-Fetch-Mode': 'navigate' });
    expect(nav.status).toBe(302);
    expect(nav.headers.location).toBe('/app-open/notes/page');
    expect((await req('/apps/notes/data.json', {}, 'POST')).status).toBe(401);
    const pre = await req(
      `/apps/notes/~${tokenFor()}/data.json`,
      {
        Origin: 'null',
        'Access-Control-Request-Method': 'PUT',
        'Access-Control-Request-Headers': 'content-type, x-evil',
      },
      'OPTIONS',
    );
    expect(pre.status).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe('null');
    expect(pre.headers['access-control-allow-methods']).toBe('PUT');
    expect(pre.headers['access-control-allow-headers']).toBe('content-type');
    expectSandboxed(pre);
    const noTok = await req(
      '/apps/notes/data.json',
      { Origin: 'null', 'Access-Control-Request-Method': 'PUT' },
      'OPTIONS',
    );
    expect(noTok.status).toBe(401);
  });

  it('lets the app’s own writes through with its token (no NanoClaw sign-in involved)', async () => {
    h.auth = { ok: false, reason: 'no' };
    const r = await req(
      `/apps/notes/~${tokenFor()}/save`,
      { 'Content-Type': 'application/json', Origin: 'null' },
      'PUT',
      '{}',
    );
    expect(r.status).toBe(200);
    expect(seen!.method).toBe('PUT');
  });

  it('is off unless switched on, and leaves other paths alone', async () => {
    vi.stubEnv('WEBCHAT_APP_PATHS', '');
    expect((await req(`/apps/notes/~${tokenFor()}/`)).status).toBe(418);
    expect((await req('/app-open/notes/')).status).toBe(418);
    vi.stubEnv('WEBCHAT_APP_PATHS', '1');
    expect((await req('/api/auth/check')).status).toBe(418);
  });

  it('finds a route by a unique first label', () => {
    const rs = [route('a.apps.example.com', 'x:1'), route('b.one.test', 'x:2'), route('b.two.test', 'x:3')];
    expect(routeForName('a', rs)?.target).toBe('x:1');
    expect(routeForName('b', rs)).toBeNull();
  });
});

describe('WebSockets', () => {
  const open = (path: string): Promise<{ ws: WsClient | null; status: number; cookie?: string[] }> =>
    new Promise((resolve) => {
      const ws = new WsClient(`ws://127.0.0.1:${ncPort}${path}`, {
        headers: { Origin: 'null', Cookie: 'nanoclaw_session=mine' },
      });
      ws.on('upgrade', (res) => resolve({ ws, status: 101, cookie: res.headers['set-cookie'] }));
      ws.on('unexpected-response', (_r, res) => resolve({ ws: null, status: res.statusCode ?? 0 }));
      ws.on('error', () => resolve({ ws: null, status: 0 }));
    });

  it('joins a socket with a token, at /ws/apps/ and /apps/, without NanoClaw’s cookies or the app’s', async () => {
    for (const prefix of ['/ws/apps', '/apps']) {
      __resetJarsForTest();
      const { ws, status, cookie } = await open(`${prefix}/notes/~${tokenFor()}/sock?x=1`);
      expect(status, prefix).toBe(101);
      expect(cookie, prefix).toBeUndefined();
      const echoed = await new Promise<string>((ok) => {
        ws!.on('message', (m) => ok(String(m)));
        ws!.send('hi');
      });
      expect(echoed).toBe('echo:hi');
      expect(wsSeen!.url).toBe('/sock?x=1');
      expect(wsSeen!.headers.cookie).toBeUndefined();
      expect(wsSeen!.headers.origin).toBeUndefined();
      expect(wsSeen!.headers['x-nanoclaw-user']).toBe('alice@example.com');
      ws!.close();
    }
    // The cookie the handshake set went to the jar.
    await open(`/ws/apps/notes/~${tokenFor()}/sock`).then((r) => r.ws?.close());
    expect(wsSeen!.headers.cookie).toBe('ws=1');
  });

  it('closes an open socket when the person signs out, and at the token’s cap', async () => {
    __setSocketRecheckForTest(50);
    try {
      const { ws, status } = await open(`/ws/apps/notes/~${tokenFor()}/sock`);
      expect(status).toBe(101);
      const closed = new Promise<void>((ok) => ws!.on('close', () => ok()));
      await endAppTokensFor(alice.userId);
      await Promise.race([closed, new Promise((_, no) => setTimeout(() => no(new Error('still open')), 2000))]);
      await getDb().run('DELETE FROM webchat_app_signouts');
      // Past its cap (counted from minting), a token no longer holds a socket open.
      const now = Date.now();
      const claims = { r: NOTES, u: alice.userId, n: 'Alice', s: 'proxy-header', i: now - TOKEN_MAX_MS + 1000 };
      expect(await stillLive(claims, now)).toBe(true);
      expect(await stillLive(claims, now + 1001)).toBe(false);
    } finally {
      __setSocketRecheckForTest();
    }
  });

  // A raw upgrade, and every byte NanoClaw writes back until it closes.
  const rawUpgrade = (path: string, waitMs = 1500): Promise<string> =>
    new Promise((resolve) => {
      const s = net.connect(ncPort, '127.0.0.1');
      let got = '';
      s.on('data', (c) => (got += c.toString('latin1')));
      s.on('close', () => resolve(got));
      s.on('error', () => undefined);
      s.write(
        `GET ${path} HTTP/1.1\r\nHost: nc.example\r\nOrigin: null\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
      );
      setTimeout(() => (s.destroy(), resolve(got)), waitMs);
    });
  const rawToken = (): string => mintAppToken('raw.apps.example.com', alice);

  it('passes on a fixed 101 and only the handshake headers; cookies to the jar', async () => {
    const got = await rawUpgrade(`/ws/apps/raw/~${rawToken()}/good`, 500);
    const head = got.split('\r\n\r\n')[0];
    expect(head.split('\r\n')[0]).toBe('HTTP/1.1 101 Switching Protocols');
    expect(head).toMatch(/\r\nsec-websocket-accept: x/);
    expect(head).not.toMatch(/set-cookie|x-other/i);
    expect(cookieHeader('raw.apps.example.com', alice.userId, '/')).toBe('k=1');
  });

  it('refuses an app handshake with a bare LF or CR, a bad status line or no 101: nothing of it reaches the browser', async () => {
    for (const path of ['bare-lf', 'bare-cr', 'status-lf', 'not-101']) {
      __resetJarsForTest();
      const got = await rawUpgrade(`/ws/apps/raw/~${rawToken()}/${path}`);
      expect(got.split('\r\n')[0], path).toBe('HTTP/1.1 502 Bad Gateway');
      expect(got, path).not.toMatch(/evil|101/);
      expect(got, path).toContain(`Content-Security-Policy: ${SANDBOX_CSP}`);
      expect(cookieHeader('raw.apps.example.com', alice.userId, '/'), path).toBeFalsy();
    }
    expect(parseHandshake(`${OK101}\r\nX: a\x01b`)).toBeNull();
    expect(parseHandshake(`${OK101}\r\nX: \xe9`)).toBeNull();
    expect(parseHandshake(`${OK101}\r\nno colon`)).toBeNull();
    expect(parseHandshake('HTTP/1.0 101 x')).toBeNull();
    expect(parseHandshake(`${OK101}\r\nSec-WebSocket-Protocol: chat\r\nVary: x`)).toEqual({
      headers: [
        ['upgrade', 'websocket'],
        ['connection', 'Upgrade'],
        ['sec-websocket-accept', 'x'],
        ['sec-websocket-protocol', 'chat'],
      ],
      cookies: [],
    });
  });

  it('refuses a plain answer with a bare LF too (502, no cookie)', async () => {
    const r = await req(`/apps/raw/~${rawToken()}/http-lf`);
    expect(r.status).toBe(502);
    expect(r.headers['set-cookie']).toBeUndefined();
    expect(cookieHeader('raw.apps.example.com', alice.userId, '/')).toBeFalsy();
  });

  it('gives up on an app that never answers the handshake', async () => {
    __setTimingForTest({ handshakeMs: 200 });
    try {
      const t0 = Date.now();
      const got = await rawUpgrade(`/ws/apps/raw/~${rawToken()}/silent`, 3000);
      expect(got.split('\r\n')[0]).toBe('HTTP/1.1 502 Bad Gateway');
      expect(Date.now() - t0).toBeLessThan(2000);
    } finally {
      __setTimingForTest();
    }
  });

  it('closes an open socket when its route goes or the person is removed', async () => {
    __setSocketRecheckForTest(50);
    const routes = h.routes;
    const waitClose = (ws: WsClient): Promise<void> =>
      new Promise((ok, no) => {
        ws.on('close', () => ok());
        setTimeout(() => no(new Error('still open')), 2000);
      });
    try {
      const a = await open(`/ws/apps/notes/~${tokenFor()}/sock`);
      expect(a.status).toBe(101);
      h.routes = routes.filter((r) => (r as GatewayRoute).hostname !== NOTES);
      await waitClose(a.ws!);
      h.routes = routes;
      const b = await open(`/ws/apps/notes/~${tokenFor()}/sock`);
      expect(b.status).toBe(101);
      await getDb().run('DELETE FROM users WHERE id = ?', alice.userId);
      await waitClose(b.ws!);
    } finally {
      h.routes = routes;
      __setSocketRecheckForTest();
      await getDb().run(
        `INSERT OR IGNORE INTO users (id, kind, display_name, created_at) VALUES (?, 'webchat', 'Alice', ?)`,
        alice.userId,
        new Date().toISOString(),
      );
    }
  });

  it('refuses a socket without a token, with a bad or another app’s token, or on a path trick', async () => {
    expect((await open('/ws/apps/notes/sock')).status).toBe(401);
    expect((await open(`/ws/apps/notes/~${'A'.repeat(60)}/sock`)).status).toBe(401);
    expect((await open(`/ws/apps/notes/~${tokenFor('other.apps.example.com')}/sock`)).status).toBe(401);
    expect((await open(`/ws/apps/notes/~${tokenFor()}/a%2F..%2Fx`)).status).toBe(400);
    expect((await open('/ws/apps/nosuch/~x/sock')).status).toBe(404);
    h.owner = false;
    expect((await open(`/ws/apps/notes/~${tokenFor()}/sock`)).status).toBe(403);
  });
});

describe('the save relay (relay.ts)', () => {
  const nav = { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
  const inFrame = { ...nav, 'Sec-Fetch-Dest': 'iframe' };
  beforeEach(() => {
    h.auth = { ...alice, ok: true };
    h.owner = true;
    vi.stubEnv('WEBCHAT_APP_PATHS_EDGE_COOKIES', '1');
    vi.stubEnv('WEBCHAT_APP_PATHS_RELAY', '1');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('the entry is NanoClaw’s page with the app in a sandboxed frame', async () => {
    const r = await req('/app-open/notes/board?x=1', nav);
    expect(r.status).toBe(200);
    const sandbox = /<iframe [^>]*sandbox="([^"]+)"/.exec(r.body)![1];
    expect(sandbox.split(' ')).toContain('allow-scripts');
    expect(sandbox).not.toMatch(/allow-same-origin|allow-top-navigation|;/);
    expect(r.body).toMatch(/data-src="\/apps\/notes\/~[\w-]+\/board\?x=1"/);
    expect(cspOf(r)).toContain(`frame-src http://127.0.0.1:${ncPort}/apps/notes/;`);
    expect(r.headers['x-frame-options']).toBe('DENY');
    // Never inside a frame itself.
    expect((await req('/app-open/notes/', inFrame)).status).toBe(403);
  });

  it('the app’s page may be framed by this origin only and stays sandboxed', async () => {
    const r = await req(`/apps/notes/~${tokenFor()}/spa`, inFrame);
    expect(r.status).toBe(200);
    expect(cspOf(r)).toMatch(/^sandbox /);
    expect(cspOf(r)).toContain("frame-ancestors 'self'");
    expect(cspOf(r)).not.toMatch(/allow-same-origin|allow-top-navigation/);
    expect(r.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(r.body).toContain("nc:'save'");
    vi.stubEnv('WEBCHAT_APP_PATHS_RELAY', '');
    const off = await req(`/apps/notes/~${tokenFor()}/spa`, inFrame);
    expect(off.body).not.toContain("nc:'save'");
    expect(off.headers['x-frame-options']).toBe('SAMEORIGIN');
    const entry = await req('/app-open/notes/', nav);
    expect(entry.status).toBe(200);
    expect(entry.body).not.toContain(WRAPPER_JS);
  });

  it('a relayed write is any write under /apps/: token, path checks, no cookie or sign-in header to the app', async () => {
    const q = Buffer.from(JSON.stringify({ m: 'PUT', h: { 'content-type': 'application/json' } })).toString(
      'base64url',
    );
    const own = {
      Origin: `http://127.0.0.1:${ncPort}`,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'text/plain;charset=UTF-8',
      Cookie: 'nanoclaw_session=s; AppServiceAuthSession=a',
      'X-MS-CLIENT-PRINCIPAL-NAME': 'mallory@example.com',
      'X-MS-TOKEN-AAD-ID-TOKEN': 'secret',
    };
    const base = `/apps/notes/~${tokenFor()}`;
    expect((await req(`${base}/echo?__nc=${q}`, own, 'POST', '{}')).status).toBe(200);
    expect(seen!.method).toBe('PUT');
    expect(seen!.headers['content-type']).toBe('application/json');
    expect(seen!.headers.cookie).toBeUndefined();
    expect(JSON.stringify(seen!.headers)).not.toMatch(/mallory|secret|nanoclaw_session/);
    expect((await req(`${base}/a%2f..%2fb?__nc=${q}`, own, 'POST', '{}')).status).toBe(400);
    // Signed in with cookies is not enough: the token is.
    expect(
      (await req(`/apps/notes/echo?__nc=${q}`, { ...own, 'Sec-Fetch-Mode': 'same-origin' }, 'POST', '{}')).status,
    ).toBe(401);
    const other = `/apps/notes/~${tokenFor('other.apps.example.com')}/echo`;
    expect((await req(other, own, 'POST', '{}')).status).toBe(401);
  });

  it('a frame whose token ended says to reload, instead of going to the entry', async () => {
    const r = await req(`/apps/notes/~${'A'.repeat(60)}/`, inFrame);
    expect([r.status, r.body]).toEqual([401, 'Reload the page.']);
  });
});

describe('apps are always sandboxed', () => {
  const URL_ = '/app-open/open/~sandbox';
  const origin = () => `http://127.0.0.1:${ncPort}`;
  const nav = { Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
  const script = { 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty', 'Sec-Fetch-Site': 'same-origin' };
  beforeEach(() => {
    h.auth = { ok: true, ...alice };
    h.owner = true;
    vi.stubEnv('WEBCHAT_APP_PATHS_EDGE_COOKIES', '1');
    vi.stubEnv('WEBCHAT_APP_PATHS_RELAY', '1');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('the page around the app has a corner tag only, no switch, even for an owner', async () => {
    const r = await req('/app-open/open/', nav);
    expect(r.status).toBe(200);
    expect(r.body).toContain('<header class="tag"');
    expect(r.body).not.toMatch(/role="switch"|<dialog|data-token|data-url|~sandbox|Turn off/);
    expect(cspOf(r)).not.toContain('~sandbox');
    expect(/<iframe[^>]*>/.exec(r.body)![0]).toContain('sandbox="allow-scripts');
  });

  it('there is no switch to call', async () => {
    const form = (b: Record<string, string>) =>
      req(
        URL_,
        { 'Content-Type': 'application/x-www-form-urlencoded', Origin: origin(), ...script },
        'POST',
        new URLSearchParams(b).toString(),
      );
    expect((await form({ to: 'off', for: '1h', t: 'x' })).status).toBe(404);
    expect((await form({ to: 'on', t: 'x' })).status).toBe(404);
    expect((await req(URL_, script)).status).toBe(404);
    expect((await req(URL_, nav)).status).toBe(404);
  });

  it('every request needs a token, sockets too', async () => {
    const page = await req('/app-open/open/', nav);
    expect(srcOf(page.body)).toMatch(/^\/apps\/open\/~/);
    expect(page.body).toContain('<header class="tag"');
    expect((await req('/apps/open/data.json', { ...script, Origin: origin() })).status).toBe(401);
    const w = await req('/apps/open/echo', { 'Content-Type': 'application/json', ...script, Origin: origin() }, 'PUT');
    expect(w.status).toBe(401);
    expect((await req('/apps/open/', { ...nav, 'Sec-Fetch-Dest': 'iframe' })).status).toBe(401);
    // A page load without a token goes to the way in, which mints one.
    const top = await req('/apps/open/x.svg', nav);
    expect([top.status, top.headers.location]).toEqual([302, '/app-open/open/x.svg']);
    const status = await new Promise<number>((resolve) => {
      const ws = new WsClient(`ws://127.0.0.1:${ncPort}/ws/apps/open/sock`, { headers: { Origin: origin() } });
      ws.on('upgrade', () => (ws.terminate(), resolve(101)));
      ws.on('unexpected-response', (_r, res) => resolve(res.statusCode ?? 0));
      ws.on('error', () => resolve(0));
    });
    expect(status).toBe(401);
  });
});

describe('connections per person and app', () => {
  it('holds rewrites per app too, so one slow app leaves room for others', async () => {
    __setTimingForTest({ rewriteWaitMs: 100 });
    try {
      const mine = await Promise.all(
        Array.from({ length: MAX_REWRITES_PER_ROUTE }, (_, i) => takeRewriteSlot(`p${i}\nslow`, 'slow')),
      );
      expect(mine.every(Boolean)).toBe(true);
      // A fifth person on the slow app waits, then is refused; another app still gets one.
      expect(await takeRewriteSlot('p9\nslow', 'slow')).toBeNull();
      const other = await takeRewriteSlot('p0\nfast', 'fast');
      expect(other).toBeTruthy();
      [...mine, other].forEach((f) => f!());
      expect(__rewriteSlotsForTest()).toEqual({ now: 0, waiting: 0 });
      expect(MAX_REWRITES_PER_ROUTE).toBeLessThan(MAX_REWRITES);
    } finally {
      __setTimingForTest();
    }
  });

  it('caps a person’s open requests to one app; the rest wait, then 503, and slots come back', async () => {
    __setTimingForTest({ rewriteWaitMs: 150 });
    try {
      const t = tokenFor();
      const held = Array.from({ length: MAX_UPSTREAM_PER_CALLER }, () => takeUpstreamSlot(`${alice.userId}\n${NOTES}`));
      const frees = await Promise.all(held);
      expect(frees.every(Boolean)).toBe(true);
      const busy = await req(`/apps/notes/~${t}/data.json`);
      expect([busy.status, busy.headers['retry-after']]).toEqual([503, '2']);
      expectSandboxed(busy);
      // Another app, or another person, is not held up.
      expect((await req(`/apps/other/~${tokenFor('other.apps.example.com')}/data.json`)).status).toBe(200);
      frees.forEach((f) => f!());
      expect((await req(`/apps/notes/~${t}/data.json`)).status).toBe(200);
      expect(__upstreamSlotsForTest().requests).toBe(0);
    } finally {
      __setTimingForTest();
    }
  });

  it('gives a slot back when the browser goes away from a stream that never ends', async () => {
    const t = tokenFor();
    await new Promise<void>((resolve) => {
      const r = http.request({ host: '127.0.0.1', port: ncPort, path: `/apps/notes/~${t}/trickle` }, () => undefined);
      r.on('error', () => undefined);
      r.end();
      setTimeout(() => (r.destroy(), resolve()), 100);
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(__upstreamSlotsForTest().requests).toBe(0);
  });

  it('caps a person’s WebSockets to one app (503), and frees them on close', async () => {
    const t = tokenFor();
    const open = (): Promise<{ status: number; ws: WsClient }> =>
      new Promise((resolve) => {
        const ws = new WsClient(`ws://127.0.0.1:${ncPort}/ws/apps/notes/~${t}/sock`);
        ws.on('upgrade', () => resolve({ status: 101, ws }));
        ws.on('unexpected-response', (_r, res) => resolve({ status: res.statusCode ?? 0, ws }));
        ws.on('error', () => resolve({ status: 0, ws }));
      });
    const socks = [];
    for (let i = 0; i < MAX_SOCKETS_PER_CALLER; i++) socks.push(await open());
    expect(socks.every((s) => s.status === 101)).toBe(true);
    const over = await open();
    expect(over.status).toBe(503);
    expect(__upstreamSlotsForTest().sockets).toBe(MAX_SOCKETS_PER_CALLER);
    await Promise.all(socks.map((s) => new Promise((r) => (s.ws.on('close', r), s.ws.close()))));
    await new Promise((r) => setTimeout(r, 50));
    expect(__upstreamSlotsForTest().sockets).toBe(0);
    const again = await open();
    expect(again.status).toBe(101);
    again.ws.terminate();
  });
});
