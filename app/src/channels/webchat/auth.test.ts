/**
 * Auth tests — bearer token gating, loopback auto-pass, IPv4-mapped IPv6
 * handling, trusted-proxy IP gating, and the minimum-token-length startup gate.
 *
 * Auth.ts reads env vars at module load (`WEBCHAT_TOKEN`, `WEBCHAT_TAILSCALE`,
 * `WEBCHAT_TRUSTED_PROXY_IPS`). Tests use `vi.resetModules()` + dynamic
 * imports so each scenario boots auth.ts with its own env snapshot.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';

// What `tailscale serve status` reports, per test: by default the legacy shape
// (Serve proxies to the main port under node-1's name).
const serve = vi.hoisted(() => ({ dedicated: false, legacyHosts: new Set(['node-1.example.ts.net']) }));
vi.mock('./tailscale-serve.js', async (orig) => ({
  ...(await orig<typeof import('./tailscale-serve.js')>()),
  serveRouting: async () => ({ dedicated: serve.dedicated, legacyHosts: serve.legacyHosts }),
}));
import { createHmac, generateKeyPairSync, sign as cryptoSign } from 'crypto';
import type { IncomingMessage } from 'http';

// Minimal IncomingMessage fake — the auth path only reads `socket.remoteAddress`
// and `headers`, so we don't need a real HTTP server.
function fakeReq(
  opts: {
    remoteAddress?: string;
    headers?: Record<string, string | string[] | undefined>;
  } = {},
): IncomingMessage {
  return {
    socket: { remoteAddress: opts.remoteAddress ?? '127.0.0.1' },
    headers: opts.headers ?? {},
  } as unknown as IncomingMessage;
}

// Header trust is an explicit operator choice (WEBCHAT_TRUSTED_PROXY_UNSIGNED);
// the tests of what it trusts opt in. The default is tested on its own below.
beforeEach(() => {
  vi.stubEnv('WEBCHAT_TRUSTED_PROXY_UNSIGNED', '1');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  serve.dedicated = false;
  // Close whichever connection module is currently loaded, then drop the
  // module cache so the next test starts clean.
  try {
    const conn = await import('../../db/connection.js');
    await conn.closeDb();
  } catch {
    // ignore
  }
  vi.resetModules();
});

// vi.resetModules() also resets the `db/connection.js` instance, so the DB is
// re-initialised here against the FRESH module (a top-level initTestDb import
// would hold the already-closed one).
async function loadAuthWithEnv(env: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) vi.stubEnv(k, '');
    else vi.stubEnv(k, v);
  }
  vi.resetModules();
  // Init the FRESH connection module so getDb() works inside the freshly
  // loaded auth.ts/roles.ts.
  const conn = await import('../../db/connection.js');
  await conn.initTestDb();
  // permissions module is optional — without `user_roles`, role helpers
  // degrade to "trust authenticated" and don't INSERT.
  return await import('./auth.js');
}

describe('assertBearerTokenStrength', () => {
  it('passes when no token is set (other auth modes)', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TOKEN: '' });
    expect(() => auth.assertBearerTokenStrength()).not.toThrow();
  });

  it('passes for a 24-char token (the minimum)', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TOKEN: 'a'.repeat(24) });
    expect(() => auth.assertBearerTokenStrength()).not.toThrow();
  });

  it('throws for a 23-char token (just below minimum)', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TOKEN: 'a'.repeat(23) });
    expect(() => auth.assertBearerTokenStrength()).toThrow(/at least 24/);
  });

  it('throws for a trivially short token', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TOKEN: 'hunter2' });
    expect(() => auth.assertBearerTokenStrength()).toThrow();
  });
});

describe('getAuthManagementInfo — loopback (Localhost only)', () => {
  it('reports loopback when WEBCHAT_HOST is unset (defaults to 127.0.0.1)', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_HOST: undefined });
    expect((await auth.getAuthManagementInfo()).loopback).toBe(true);
  });

  it('reports loopback for loopback bind hosts', async () => {
    for (const host of ['127.0.0.1', '127.1.2.3', '::1', 'localhost']) {
      const auth = await loadAuthWithEnv({ WEBCHAT_HOST: host });
      expect((await auth.getAuthManagementInfo()).loopback).toBe(true);
    }
  });

  it('reports NOT loopback when bound to all interfaces (0.0.0.0)', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_HOST: '0.0.0.0' });
    expect((await auth.getAuthManagementInfo()).loopback).toBe(false);
  });
});

describe('authenticateRequest — bearer', () => {
  const TOKEN = 'a'.repeat(32);

  it('accepts a matching Authorization Bearer header', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TOKEN: TOKEN });
    const req = fakeReq({
      remoteAddress: '203.0.113.5',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const result = await auth.authenticateRequest(req);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.source).toBe('bearer');
  });

  it('accepts a bearer subprotocol on the WS upgrade', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TOKEN: TOKEN });
    const req = fakeReq({
      remoteAddress: '203.0.113.5',
      headers: { 'sec-websocket-protocol': `bearer.${TOKEN}` },
    });
    const result = await auth.authenticateRequest(req);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.source).toBe('bearer');
  });

  it('rejects a wrong token (timing-safe compare returns false)', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TOKEN: TOKEN });
    const req = fakeReq({
      remoteAddress: '203.0.113.5',
      headers: { authorization: `Bearer wrong-token-of-the-same-length-aaaa` },
    });
    const result = await auth.authenticateRequest(req);
    expect(result.ok).toBe(false);
  });

  it('rejects when no token sent and not on loopback', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TOKEN: TOKEN });
    const req = fakeReq({ remoteAddress: '203.0.113.5' });
    const result = await auth.authenticateRequest(req);
    expect(result.ok).toBe(false);
  });
});

describe('loopbackVisitorWithoutSignIn — who is sent to the tailnet address', () => {
  const local = (headers: Record<string, string> = {}) =>
    fakeReq({ remoteAddress: '127.0.0.1', headers: { host: 'localhost:3101', ...headers } });

  it('a localhost browser that cannot be signed in, on a Tailscale install', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true', WEBCHAT_TOKEN: '' });
    expect(await auth.loopbackVisitorWithoutSignIn(local())).toBe(true);
  });

  it("never Serve's own requests (they carry the identity header), so no redirect loop", async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true', WEBCHAT_TOKEN: '' });
    expect(await auth.loopbackVisitorWithoutSignIn(local({ 'tailscale-user-login': 'jane@example.com' }))).toBe(false);
  });

  it('never a proxy forwarding a visitor under a public name, nor a non-loopback caller', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true', WEBCHAT_TOKEN: '' });
    expect(await auth.loopbackVisitorWithoutSignIn(local({ host: 'chat.example.com' }))).toBe(false);
    expect(
      await auth.loopbackVisitorWithoutSignIn(
        fakeReq({ remoteAddress: '203.0.113.7', headers: { host: 'localhost:3101' } }),
      ),
    ).toBe(false);
  });

  it('never when the visitor IS signed in (bearer), nor on an install without Tailscale sign-in', async () => {
    const token = 'a'.repeat(32);
    const withBearer = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true', WEBCHAT_TOKEN: token });
    expect(await withBearer.loopbackVisitorWithoutSignIn(local({ authorization: `Bearer ${token}` }))).toBe(false);
    const localhostOnly = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: '', WEBCHAT_TOKEN: '' });
    expect(await localhostOnly.loopbackVisitorWithoutSignIn(local())).toBe(false);
  });
});

describe('authenticateRequest — loopback bypass', () => {
  it('auto-passes loopback when no explicit auth is configured', async () => {
    const auth = await loadAuthWithEnv({});
    const req = fakeReq({ remoteAddress: '127.0.0.1' });
    const result = await auth.authenticateRequest(req);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.source).toBe('localhost');
  });

  it('treats IPv4-mapped IPv6 (::ffff:127.0.0.1) as loopback', async () => {
    const auth = await loadAuthWithEnv({});
    const req = fakeReq({ remoteAddress: '::ffff:127.0.0.1' });
    const result = await auth.authenticateRequest(req);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.source).toBe('localhost');
  });

  it('treats ::1 as loopback', async () => {
    const auth = await loadAuthWithEnv({});
    const req = fakeReq({ remoteAddress: '::1' });
    const result = await auth.authenticateRequest(req);
    expect(result.ok).toBe(true);
  });

  it('DISABLES loopback bypass when WEBCHAT_TOKEN is set', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TOKEN: 'a'.repeat(32) });
    const req = fakeReq({ remoteAddress: '127.0.0.1' });
    const result = await auth.authenticateRequest(req);
    // No bearer presented — must reject even though it's loopback.
    expect(result.ok).toBe(false);
  });

  it('DISABLES loopback bypass when tailscale is enabled', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true' });
    const req = fakeReq({ remoteAddress: '127.0.0.1' });
    const result = await auth.authenticateRequest(req);
    // Tailscale whois on 127.0.0.1 returns nothing — and loopback is disabled.
    expect(result.ok).toBe(false);
  });
});

describe('tailscaleServeIdentity — serve HTTPS header, loopback-gated', () => {
  const SERVE = new Set(['node-1.example.ts.net']);
  const serveReq = (remoteAddress: string, host: string, login?: string) =>
    fakeReq({ remoteAddress, headers: { host, ...(login ? { 'tailscale-user-login': login } : {}) } });

  it('returns the login when the header arrives on loopback for a name Serve fronts', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true' });
    expect(
      auth.tailscaleServeIdentity(serveReq('127.0.0.1', 'node-1.example.ts.net', 'alice@github'), '127.0.0.1', SERVE),
    ).toBe('alice@github');
    expect(
      auth.tailscaleServeIdentity(
        serveReq('127.0.0.1', 'NODE-1.example.ts.net:443', 'alice@github'),
        '127.0.0.1',
        SERVE,
      ),
    ).toBe('alice@github');
  });

  it('matches a front on another port by name and port, and only that port', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true' });
    const at8443 = new Set(['node-1.example.ts.net:8443']);
    expect(
      auth.tailscaleServeIdentity(
        serveReq('127.0.0.1', 'node-1.example.ts.net:8443', 'alice@github'),
        '127.0.0.1',
        at8443,
      ),
    ).toBe('alice@github');
    // The same name on 443 is another front (here, another install's).
    expect(
      auth.tailscaleServeIdentity(serveReq('127.0.0.1', 'node-1.example.ts.net', 'alice@github'), '127.0.0.1', at8443),
    ).toBeNull();
  });

  it('rejects the header from a non-loopback source (spoof guard)', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true' });
    // A LAN attacker hitting :PORT directly and forging the header must NOT be trusted.
    expect(
      auth.tailscaleServeIdentity(serveReq('10.0.0.10', 'node-1.example.ts.net', 'attacker@evil'), '10.0.0.10', SERVE),
    ).toBeNull();
  });

  it('rejects the header on loopback under any other name (a tunnel or local proxy)', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true' });
    for (const host of ['chat.example.com', 'localhost:3100', '127.0.0.1:3100', '']) {
      expect(
        auth.tailscaleServeIdentity(serveReq('127.0.0.1', host, 'owner@github'), '127.0.0.1', SERVE),
        host,
      ).toBeNull();
    }
    // …and under any name at all when Serve fronts nothing.
    expect(
      auth.tailscaleServeIdentity(
        serveReq('127.0.0.1', 'node-1.example.ts.net', 'owner@github'),
        '127.0.0.1',
        new Set(),
      ),
    ).toBeNull();
  });

  it('returns null on loopback when the header is absent', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true' });
    expect(auth.tailscaleServeIdentity(serveReq('127.0.0.1', 'node-1.example.ts.net'), '127.0.0.1', SERVE)).toBeNull();
  });
});

describe('authenticateRequest — tailscale serve header path', () => {
  it('authenticates a loopback serve request as the same webchat:tailscale id whois mints', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true' });
    const req = fakeReq({
      remoteAddress: '127.0.0.1',
      headers: { host: 'node-1.example.ts.net', 'tailscale-user-login': 'Alice@Github' },
    });
    const result = await auth.authenticateRequest(req);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.source).toBe('tailscale');
      // Same normalization as the whois path → identity continuity across http→https.
      expect(result.userId).toBe('webchat:tailscale:alice@github');
    }
  });

  it('does NOT trust the serve header on loopback under a name Serve is not fronting', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true' });
    const req = fakeReq({
      remoteAddress: '127.0.0.1',
      headers: { host: 'chat.example.com', 'tailscale-user-login': 'owner@github' },
    });
    const result = await auth.authenticateRequest(req);
    if (result.ok) expect(result.userId).not.toBe('webchat:tailscale:owner@github');
  });

  it('does NOT trust the serve header from a non-loopback IP (falls through to reject)', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true' });
    const req = fakeReq({ remoteAddress: '10.0.0.10', headers: { 'tailscale-user-login': 'attacker@evil' } });
    const result = await auth.authenticateRequest(req);
    // whois on a LAN IP returns nothing (no tailscale binary in tests) → Unauthorized.
    expect(result.ok).toBe(false);
  });

  it('ignores the serve header when WEBCHAT_TAILSCALE is off, and does not hand its visitor the localhost owner', async () => {
    const auth = await loadAuthWithEnv({});
    const req = fakeReq({ remoteAddress: '127.0.0.1', headers: { 'tailscale-user-login': 'alice@github' } });
    // Serve relayed a tailnet visitor: not a tailscale id (Tailscale sign-in
    // is off), and not the person at this machine either.
    expect((await auth.authenticateRequest(req)).ok).toBe(false);
  });
});

describe('the dedicated Tailscale Serve listener', () => {
  const onListener = async (auth: typeof import('./auth.js'), headers: Record<string, string>) => {
    const socket = { remoteAddress: '127.0.0.1' };
    auth.markServeSocket(socket);
    return { socket, headers } as unknown as IncomingMessage;
  };

  it("believes Serve's header on a connection that arrived on the listener, whatever the Host", async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true' });
    serve.dedicated = true;
    const req = await onListener(auth, { host: 'anything.example', 'tailscale-user-login': 'Alice@Github' });
    const result = await auth.authenticateRequest(req);
    expect(result.ok && result.userId).toBe('webchat:tailscale:alice@github');
  });

  it('refuses the header on the MAIN port once Serve points at the listener, even under the Serve name', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true' });
    serve.dedicated = true;
    const req = fakeReq({
      remoteAddress: '127.0.0.1',
      headers: { host: 'node-1.example.ts.net', 'tailscale-user-login': 'owner@github' },
    });
    // A loopback forwarder that kept the Serve name as Host is exactly the forgery.
    expect((await auth.authenticateRequest(req)).ok).toBe(false);
  });

  it('keeps the legacy main-port path only while Serve still proxies there', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true' });
    const req = () =>
      fakeReq({
        remoteAddress: '127.0.0.1',
        headers: { host: 'node-1.example.ts.net', 'tailscale-user-login': 'a@b' },
      });
    serve.dedicated = false;
    expect((await auth.authenticateRequest(req())).ok).toBe(true);
    serve.legacyHosts = new Set();
    try {
      expect((await auth.authenticateRequest(req())).ok).toBe(false);
    } finally {
      serve.legacyHosts = new Set(['node-1.example.ts.net']);
    }
  });

  it('ignores a trusted-proxy header there, even when loopback is a trusted proxy', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true', WEBCHAT_TRUSTED_PROXY_IPS: '127.0.0.1' });
    serve.dedicated = true;
    const req = await onListener(auth, { host: 'node-1.example.ts.net', 'x-forwarded-user': 'owner@example.com' });
    expect((await auth.authenticateRequest(req)).ok).toBe(false);
  });

  it('never grants the localhost owner on the listener, even with no auth method configured', async () => {
    const auth = await loadAuthWithEnv({});
    const req = await onListener(auth, { host: 'node-1.example.ts.net' });
    expect((await auth.authenticateRequest(req)).ok).toBe(false);
  });
});

describe('localhost owner — only for a browser on this machine', () => {
  // A Cloudflare tunnel (cloudflared) or reverse proxy on this machine dials
  // in from loopback; the edge's headers say a visitor was relayed.
  it.each([
    ['x-forwarded-for', '198.51.100.7'],
    ['cf-connecting-ip', '198.51.100.7'],
    ['cf-ray', '8a1b2c3d4e5f-AMS'],
    ['forwarded', 'for=198.51.100.7'],
    ['x-real-ip', '198.51.100.7'],
    ['x-forwarded-host', 'chat.example.com'],
  ])('refuses a loopback request relayed with %s', async (header, value) => {
    const auth = await loadAuthWithEnv({});
    const req = fakeReq({ remoteAddress: '127.0.0.1', headers: { host: 'chat.example.com', [header]: value } });
    expect((await auth.authenticateRequest(req)).ok).toBe(false);
  });

  it('still signs in the local browser', async () => {
    const auth = await loadAuthWithEnv({});
    const req = fakeReq({ remoteAddress: '127.0.0.1', headers: { host: 'localhost:3100' } });
    const result = await auth.authenticateRequest(req);
    expect(result.ok && result.source).toBe('localhost');
  });
});

describe('authenticateRequest — trusted proxy header', () => {
  it('accepts a header from a configured proxy IP', async () => {
    const auth = await loadAuthWithEnv({
      WEBCHAT_TRUSTED_PROXY_IPS: '10.0.0.5',
    });
    const req = fakeReq({
      remoteAddress: '10.0.0.5',
      headers: { 'x-forwarded-user': 'alice@example.com' },
    });
    const result = await auth.authenticateRequest(req);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.source).toBe('proxy-header');
      expect(result.userId).toContain('alice');
    }
  });

  it('rejects a header from a NON-trusted source IP', async () => {
    const auth = await loadAuthWithEnv({
      WEBCHAT_TRUSTED_PROXY_IPS: '10.0.0.5',
    });
    const req = fakeReq({
      remoteAddress: '203.0.113.99',
      headers: { 'x-forwarded-user': 'attacker@example.com' },
    });
    const result = await auth.authenticateRequest(req);
    expect(result.ok).toBe(false);
  });

  it('accepts via CIDR match', async () => {
    const auth = await loadAuthWithEnv({
      WEBCHAT_TRUSTED_PROXY_IPS: '10.0.0.0/24',
    });
    const req = fakeReq({
      remoteAddress: '10.0.0.42',
      headers: { 'x-forwarded-user': 'bob@example.com' },
    });
    const result = await auth.authenticateRequest(req);
    expect(result.ok).toBe(true);
  });

  it('rejects a CIDR-out-of-range source', async () => {
    const auth = await loadAuthWithEnv({
      WEBCHAT_TRUSTED_PROXY_IPS: '10.0.0.0/24',
    });
    const req = fakeReq({
      remoteAddress: '10.0.1.1',
      headers: { 'x-forwarded-user': 'bob@example.com' },
    });
    const result = await auth.authenticateRequest(req);
    expect(result.ok).toBe(false);
  });

  // The mode selects the IP gate, NOT which headers are understood. An
  // explicit IP list used to read only TRUSTED_PROXY_HEADER, so hardening
  // `auto` → a specific IP silently 401'd every EasyAuth login.
  it('accepts an Azure EasyAuth header pair from a configured proxy IP', async () => {
    const auth = await loadAuthWithEnv({
      WEBCHAT_TRUSTED_PROXY_IPS: '10.0.0.5',
    });
    const req = fakeReq({
      remoteAddress: '10.0.0.5',
      headers: {
        'x-ms-client-principal-name': 'Carol.Smith@example.com',
        'x-ms-client-principal': 'eyJjbGFpbXMiOltdfQ==',
      },
    });
    const result = await auth.authenticateRequest(req);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.source).toBe('proxy-header');
      // Same id the `auto` mode mints, so roles survive the tightening.
      expect(result.userId).toBe('webchat:carol.smith@example.com');
    }
  });

  it('accepts a Cloudflare Access header pair from a configured proxy IP', async () => {
    const auth = await loadAuthWithEnv({
      WEBCHAT_TRUSTED_PROXY_IPS: '10.0.0.5',
    });
    const req = fakeReq({
      remoteAddress: '10.0.0.5',
      headers: {
        'cf-access-authenticated-user-email': 'dave@example.com',
        'cf-access-jwt-assertion': 'header.payload.sig',
      },
    });
    const result = await auth.authenticateRequest(req);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.userId).toBe('webchat:dave@example.com');
  });

  it('rejects an EasyAuth header pair from an untrusted source IP', async () => {
    const auth = await loadAuthWithEnv({
      WEBCHAT_TRUSTED_PROXY_IPS: '10.0.0.5',
    });
    const req = fakeReq({
      remoteAddress: '192.168.0.200',
      headers: {
        'x-ms-client-principal-name': 'attacker@example.com',
        'x-ms-client-principal': 'eyJjbGFpbXMiOltdfQ==',
      },
    });
    const result = await auth.authenticateRequest(req);
    expect(result.ok).toBe(false);
  });

  it('rejects an empty identity header rather than minting a handle-less id', async () => {
    const auth = await loadAuthWithEnv({
      WEBCHAT_TRUSTED_PROXY_IPS: '10.0.0.5',
    });
    const req = fakeReq({
      remoteAddress: '10.0.0.5',
      headers: {
        'x-ms-client-principal-name': '',
        'x-ms-client-principal': 'eyJjbGFpbXMiOltdfQ==',
      },
    });
    const result = await auth.authenticateRequest(req);
    expect(result.ok).toBe(false);
  });

  it('still honours the configured header when no platform pair is present', async () => {
    const auth = await loadAuthWithEnv({
      WEBCHAT_TRUSTED_PROXY_IPS: '10.0.0.5',
      WEBCHAT_TRUSTED_PROXY_HEADER: 'x-custom-user',
    });
    const req = fakeReq({
      remoteAddress: '10.0.0.5',
      headers: { 'x-custom-user': 'erin@example.com' },
    });
    const result = await auth.authenticateRequest(req);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.userId).toBe('webchat:erin@example.com');
  });
});

describe('trusted proxy addresses — IPv4, IPv6, mapped, CIDR', () => {
  it('matches IPv6 addresses and prefixes', async () => {
    const auth = await loadAuthWithEnv({});
    const list = ['2001:db8::5', 'fd7a:115c:a1e0::/48'];
    expect(auth.isTrustedProxyIp('2001:db8::5', list)).toBe(true);
    expect(auth.isTrustedProxyIp('2001:DB8:0:0::5', list)).toBe(true);
    expect(auth.isTrustedProxyIp('fd7a:115c:a1e0:ab12::1', list)).toBe(true);
    expect(auth.isTrustedProxyIp('fd7a:115c:a1e1::1', list)).toBe(false);
    expect(auth.isTrustedProxyIp('2001:db8::6', list)).toBe(false);
  });

  it('treats IPv4-mapped IPv6 as the IPv4 it maps, on either side', async () => {
    const auth = await loadAuthWithEnv({});
    expect(auth.isTrustedProxyIp('::ffff:10.0.0.5', ['10.0.0.0/8'])).toBe(true);
    expect(auth.isTrustedProxyIp('10.0.2.3', ['::ffff:10.0.0.0/104'])).toBe(true);
    expect(auth.isTrustedProxyIp('11.0.0.1', ['::ffff:10.0.0.0/104'])).toBe(false);
    expect(auth.isTrustedProxyIp('10.0.0.5', ['::ffff:10.0.0.5'])).toBe(true);
  });

  it('keeps families apart and skips entries that are not addresses', async () => {
    const auth = await loadAuthWithEnv({});
    expect(auth.isTrustedProxyIp('10.0.0.5', ['::/0'])).toBe(false);
    expect(auth.isTrustedProxyIp('::1', ['0.0.0.0/0'])).toBe(false);
    expect(auth.isTrustedProxyIp('10.0.0.5', ['proxy.local', '10.0.0.0/33', '10.0.0.5/8/1', '10.0.0.5'])).toBe(true);
    expect(auth.isTrustedProxyIp('10.0.0.6', ['proxy.local', '10.0.0.0/33'])).toBe(false);
    expect(auth.isTrustedProxyIp('not-an-ip', ['0.0.0.0/0'])).toBe(false);
  });

  it('authenticates through an IPv6 proxy hop', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TRUSTED_PROXY_IPS: '2001:db8::/32' });
    const req = fakeReq({ remoteAddress: '2001:db8::10', headers: { 'x-forwarded-user': 'alice@example.com' } });
    const result = await auth.authenticateRequest(req);
    expect(result.ok && result.source).toBe('proxy-header');
  });
});

describe('canonicalizeWebchatUserId', () => {
  it('folds an SSO/proxy webchat id to the lowercased form the auth layer mints', async () => {
    const auth = await import('./auth.js');
    // Mirrors the proxy-header path: webchat:${normalizeId(identity)}
    expect(auth.canonicalizeWebchatUserId('webchat:Sam@Example.com')).toBe('webchat:sam@example.com');
  });

  it('preserves the tailscale infix while folding the handle', async () => {
    const auth = await import('./auth.js');
    expect(auth.canonicalizeWebchatUserId('webchat:tailscale:Alice@Tailnet.TS.net')).toBe(
      'webchat:tailscale:alice@tailnet.ts.net',
    );
  });

  it('replaces disallowed characters with hyphens (matching normalizeId)', async () => {
    const auth = await import('./auth.js');
    expect(auth.canonicalizeWebchatUserId('webchat:User Name!')).toBe('webchat:user-name-');
  });

  it('leaves non-webchat ids untouched (other channels own their handles)', async () => {
    const auth = await import('./auth.js');
    expect(auth.canonicalizeWebchatUserId('slack:U012AB')).toBe('slack:U012AB');
    expect(auth.canonicalizeWebchatUserId('discord:Sam#1234')).toBe('discord:Sam#1234');
  });

  it('is idempotent and leaves fixed ids (owner/local-owner) stable', async () => {
    const auth = await import('./auth.js');
    expect(auth.canonicalizeWebchatUserId('webchat:owner')).toBe('webchat:owner');
    expect(auth.canonicalizeWebchatUserId('webchat:local-owner')).toBe('webchat:local-owner');
    const once = auth.canonicalizeWebchatUserId('webchat:Sam@Example.com');
    expect(auth.canonicalizeWebchatUserId(once)).toBe(once);
  });
});

describe('tailscaleReprobeDue — re-probe cadence (pure)', () => {
  it('re-probes eagerly while down/unknown (>= 10s), not before', async () => {
    const auth = await import('./auth.js');
    // Unknown (never probed) and explicitly-down both use the eager interval.
    expect(auth.tailscaleReprobeDue(null, 0, 9_999)).toBe(false);
    expect(auth.tailscaleReprobeDue(null, 0, 10_000)).toBe(true);
    expect(auth.tailscaleReprobeDue(false, 100_000, 109_999)).toBe(false);
    expect(auth.tailscaleReprobeDue(false, 100_000, 110_000)).toBe(true);
  });

  it('re-probes lazily once up (>= 60s), not before', async () => {
    const auth = await import('./auth.js');
    expect(auth.tailscaleReprobeDue(true, 100_000, 159_999)).toBe(false);
    expect(auth.tailscaleReprobeDue(true, 100_000, 160_000)).toBe(true);
  });
});

describe('probeTailscaleHealth — cached flag tracks the probe result', () => {
  it('self-heals false → true when tailscale appears (the "added later" case)', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true' });
    // Boot probe: binary absent → healthy false (this is the bug's starting state).
    await auth.probeTailscaleHealth(async () => ({ ok: false, notInstalled: true }));
    expect((await auth.getAuthInfo()).tailscaleHealthy).toBe(false);
    // Operator installs tailscale; a later probe must flip the flag without a restart.
    await auth.probeTailscaleHealth(async () => ({ ok: true, notInstalled: false }));
    expect((await auth.getAuthInfo()).tailscaleHealthy).toBe(true);
  });

  it('flips true → false when a probe later fails (tailscaled down)', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true' });
    await auth.probeTailscaleHealth(async () => ({ ok: true, notInstalled: false }));
    expect((await auth.getAuthInfo()).tailscaleHealthy).toBe(true);
    await auth.probeTailscaleHealth(async () => ({ ok: false, notInstalled: false }));
    expect((await auth.getAuthInfo()).tailscaleHealthy).toBe(false);
  });

  it('detects host presence even when WEBCHAT_TAILSCALE is off, but keeps auth gated', async () => {
    const auth = await loadAuthWithEnv({});
    let ran = false;
    await auth.probeTailscaleHealth(async () => {
      ran = true;
      return { ok: true, notInstalled: false };
    });
    // Detection runs regardless of the auth flag — that's the wizard fix.
    expect(ran).toBe(true);
    // Pre-auth login hint stays gated: tailscale isn't an enabled method here.
    expect((await auth.getAuthInfo()).tailscaleHealthy).toBe(false);
    // But the owner-facing management view sees the real running tailnet, so the
    // wizard's Tailscale step can offer to enable it.
    expect((await auth.getAuthManagementInfo()).tailscale.healthy).toBe(true);
    expect((await auth.getAuthManagementInfo()).tailscale.enabled).toBe(false);
  });

  it('collapses concurrent callers onto one in-flight probe', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TAILSCALE: 'true' });
    let calls = 0;
    const runner = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 20));
      return { ok: true, notInstalled: false };
    };
    await Promise.all([auth.probeTailscaleHealth(runner), auth.probeTailscaleHealth(runner)]);
    expect(calls).toBe(1);
    expect((await auth.getAuthInfo()).tailscaleHealthy).toBe(true);
  });
});

// ── OIDC ──────────────────────────────────────────────────────────────────
//
// A real RSA keypair, a stubbed JWKS endpoint, and tokens minted in-test. No
// network, no Azure. Every case also runs with NO other auth method configured,
// so a refused token lands on 401 rather than being rescued by a fallback —
// which is what makes each refusal observable.
describe('authenticateRequest — OIDC bearer / EasyAuth id token', () => {
  const ISS = 'https://login.microsoftonline.com/test-tenant/v2.0';
  const AUD = 'test-audience-client-id';
  const JWKS_URI = 'https://jwks.test/keys';
  const KID_A = 'kid-a';
  const KID_B = 'kid-b';
  const keyA = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyB = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwkOf = (k: typeof keyA, kid: string) => ({
    ...(k.publicKey.export({ format: 'jwk' }) as object),
    kid,
    alg: 'RS256',
    use: 'sig',
  });

  const b64u = (x: string | Buffer): string => Buffer.from(x).toString('base64url');
  const nowS = () => Math.floor(Date.now() / 1000);
  const baseClaims = () => ({
    iss: ISS,
    aud: AUD,
    exp: nowS() + 3600,
    nbf: nowS() - 60,
    preferred_username: 'Jane.Doe@Example.com',
    name: 'Jane Doe',
    oid: '00000000-0000-0000-0000-000000000001',
  });

  function mint(
    claims: Record<string, unknown>,
    opts: { alg?: string; kid?: string | null; key?: typeof keyA; hsSecret?: string } = {},
  ): string {
    const header: Record<string, unknown> = { alg: opts.alg ?? 'RS256', typ: 'JWT' };
    if (opts.kid !== null) header.kid = opts.kid ?? KID_A;
    const h = b64u(JSON.stringify(header));
    const p = b64u(JSON.stringify(claims));
    let sig = 'x'; // non-empty so the token still LOOKS like a JWT and reaches the verifier
    if (header.alg === 'RS256')
      sig = b64u(cryptoSign('sha256', Buffer.from(`${h}.${p}`), (opts.key ?? keyA).privateKey));
    else if (header.alg === 'HS256')
      sig = b64u(
        createHmac('sha256', opts.hsSecret ?? '')
          .update(`${h}.${p}`)
          .digest(),
      );
    return `${h}.${p}.${sig}`;
  }

  let servedKeys: unknown[] = [];
  // Count through the mock's own recorder: a closure counter inside the impl goes
  // blind the moment a test swaps the impl with mockRejectedValue(...).
  const calls = (): number => (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
  const OIDC_ONLY = {
    WEBCHAT_TOKEN: '',
    WEBCHAT_TAILSCALE: '',
    WEBCHAT_TRUSTED_PROXY_IPS: '',
    WEBCHAT_OIDC_ISSUER: ISS,
    WEBCHAT_OIDC_AUDIENCE: AUD,
    WEBCHAT_OIDC_JWKS_URI: JWKS_URI,
  };

  beforeEach(() => {
    servedKeys = [jwkOf(keyA, KID_A)];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        if (String(url) !== JWKS_URI) throw new Error(`unexpected fetch: ${String(url)}`);
        return { ok: true, status: 200, json: async () => ({ keys: servedKeys }) };
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const bearer = (token: string, ip = '203.0.113.7') =>
    fakeReq({ remoteAddress: ip, headers: { authorization: `Bearer ${token}` } });

  it('accepts a valid RS256 token as a Bearer and mints the same id the proxy path would', async () => {
    const auth = await loadAuthWithEnv(OIDC_ONLY);
    const r = await auth.authenticateRequest(bearer(mint(baseClaims())));
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.source).toBe('oidc');
      // normalizeId lowercases: the row EasyAuth's header path created for this person.
      expect(r.userId).toBe('webchat:jane.doe@example.com');
      expect(r.displayName).toBe('Jane Doe');
    }
    expect(calls()).toBe(1);
  });

  it('keeps one name per person: the header fallback uses the name a verified sign-in recorded', async () => {
    const auth = await loadAuthWithEnv({ ...OIDC_ONLY, WEBCHAT_TRUSTED_PROXY_IPS: '10.0.0.5' });
    const conn = await import('../../db/connection.js');
    await (await import('../../db/migrations/index.js')).runMigrations(conn.getDb());
    const first = await auth.authenticateRequest(bearer(mint(baseClaims())));
    expect(first.ok && first.displayName).toBe('Jane Doe');
    // An hour later the token has expired; EasyAuth's headers carry the request.
    const fallback = await auth.authenticateRequest(
      fakeReq({
        remoteAddress: '10.0.0.5',
        headers: {
          'x-ms-client-principal-name': 'Jane.Doe@Example.com',
          'x-ms-client-principal': 'eyJjbGFpbXMiOltdfQ==',
        },
      }),
    );
    expect(fallback.ok).toBe(true);
    if (fallback.ok) {
      expect(fallback.source).toBe('proxy-header');
      expect(fallback.userId).toBe('webchat:jane.doe@example.com');
      expect(fallback.displayName).toBe('Jane Doe');
    }
  });

  it('takes a new spelling of the principal the header itself recorded', async () => {
    const auth = await loadAuthWithEnv({ ...OIDC_ONLY, WEBCHAT_TRUSTED_PROXY_IPS: '10.0.0.5' });
    const conn = await import('../../db/connection.js');
    await (await import('../../db/migrations/index.js')).runMigrations(conn.getDb());
    const viaHeader = (principal: string) =>
      auth.authenticateRequest(
        fakeReq({
          remoteAddress: '10.0.0.5',
          headers: { 'x-ms-client-principal-name': principal, 'x-ms-client-principal': 'eyJjbGFpbXMiOltdfQ==' },
        }),
      );
    const before = await viaHeader('jane.doe@example.com');
    expect(before.ok && before.displayName).toBe('jane.doe@example.com');
    const after = await viaHeader('Jane.Doe@Example.com');
    expect(after.ok && after.userId).toBe('webchat:jane.doe@example.com');
    expect(after.ok && after.displayName).toBe('Jane.Doe@Example.com');
    const { getUser } = await import('../../modules/permissions/db/users.js');
    expect((await getUser('webchat:jane.doe@example.com'))?.display_name).toBe('Jane.Doe@Example.com');
  });

  it('accepts the same token forwarded by EasyAuth in x-ms-token-aad-id-token', async () => {
    const auth = await loadAuthWithEnv(OIDC_ONLY);
    const req = fakeReq({ remoteAddress: '203.0.113.7', headers: { 'x-ms-token-aad-id-token': mint(baseClaims()) } });
    const r = await auth.authenticateRequest(req);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.source).toBe('oidc');
  });

  it('refuses alg=none', async () => {
    const auth = await loadAuthWithEnv(OIDC_ONLY);
    expect((await auth.authenticateRequest(bearer(mint(baseClaims(), { alg: 'none' })))).ok).toBe(false);
  });

  it('refuses HS256 signed with the public key as the HMAC secret (algorithm confusion)', async () => {
    const auth = await loadAuthWithEnv(OIDC_ONLY);
    const pubPem = keyA.publicKey.export({ format: 'pem', type: 'spki' }) as string;
    const t = mint(baseClaims(), { alg: 'HS256', hsSecret: pubPem });
    expect((await auth.authenticateRequest(bearer(t))).ok).toBe(false);
  });

  it('refuses a token signed by a key that is not in the JWKS', async () => {
    const auth = await loadAuthWithEnv(OIDC_ONLY);
    // kid claims to be A, but the signature is B's
    expect((await auth.authenticateRequest(bearer(mint(baseClaims(), { key: keyB })))).ok).toBe(false);
  });

  it('refuses wrong iss, wrong aud, expired exp, and future nbf — each independently', async () => {
    const auth = await loadAuthWithEnv(OIDC_ONLY);
    const cases: Array<Record<string, unknown>> = [
      { ...baseClaims(), iss: 'https://login.microsoftonline.com/other-tenant/v2.0' },
      { ...baseClaims(), aud: 'some-other-app' },
      { ...baseClaims(), exp: nowS() - 600 },
      { ...baseClaims(), nbf: nowS() + 600 },
    ];
    for (const c of cases) expect((await auth.authenticateRequest(bearer(mint(c)))).ok).toBe(false);
  });

  it('accepts aud given as an array that contains the audience', async () => {
    const auth = await loadAuthWithEnv(OIDC_ONLY);
    const r = await auth.authenticateRequest(bearer(mint({ ...baseClaims(), aud: ['other', AUD] })));
    expect(r.ok).toBe(true);
  });

  it('tolerates clock skew inside the window, not outside it', async () => {
    const auth = await loadAuthWithEnv(OIDC_ONLY);
    expect((await auth.authenticateRequest(bearer(mint({ ...baseClaims(), exp: nowS() - 60 })))).ok).toBe(true);
    expect((await auth.authenticateRequest(bearer(mint({ ...baseClaims(), exp: nowS() - 180 })))).ok).toBe(false);
  });

  it('falls back through the claim order preferred_username → upn → email, and refuses with none', async () => {
    const auth = await loadAuthWithEnv(OIDC_ONLY);
    const noPref = { ...baseClaims() } as Record<string, unknown>;
    delete noPref.preferred_username;
    let r = await auth.authenticateRequest(bearer(mint({ ...noPref, upn: 'Upn.User@Example.com' })));
    expect(r.ok && r.userId).toBe('webchat:upn.user@example.com');
    r = await auth.authenticateRequest(bearer(mint({ ...noPref, email: 'Mail.User@Example.com' })));
    expect(r.ok && r.userId).toBe('webchat:mail.user@example.com');
    expect((await auth.authenticateRequest(bearer(mint(noPref)))).ok).toBe(false);
  });

  it('a JWT-shaped string that is not a JWT falls through without crashing (and is refused when nothing else applies)', async () => {
    const auth = await loadAuthWithEnv(OIDC_ONLY);
    expect((await auth.authenticateRequest(bearer('not.a.jwt'))).ok).toBe(false);
  });

  it('an unknown kid triggers one fetch, not a refetch storm, and is refused', async () => {
    const auth = await loadAuthWithEnv(OIDC_ONLY);
    expect((await auth.authenticateRequest(bearer(mint(baseClaims(), { kid: 'nobody-knows-me' })))).ok).toBe(false);
    // First lookup fetched; the miss must NOT refetch inside the rate-limit window.
    expect(calls()).toBe(1);
  });

  it('survives key rotation: a new kid is picked up once the refetch window has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = new Date('2026-09-14T12:00:00Z');
    vi.setSystemTime(t0);
    const auth = await loadAuthWithEnv(OIDC_ONLY);

    // Warm the cache with key A.
    expect((await auth.authenticateRequest(bearer(mint(baseClaims())))).ok).toBe(true);
    expect(calls()).toBe(1);

    // Entra rotates: JWKS now serves B only; a token signed by B arrives immediately.
    servedKeys = [jwkOf(keyB, KID_B)];
    const tokenB = () => mint(baseClaims(), { kid: KID_B, key: keyB });
    expect((await auth.authenticateRequest(bearer(tokenB()))).ok).toBe(false); // inside the 60s rate limit
    expect(calls()).toBe(1);

    // 61 seconds later the unknown kid is allowed to refetch — and B verifies.
    vi.setSystemTime(new Date(t0.getTime() + 61_000));
    expect((await auth.authenticateRequest(bearer(tokenB()))).ok).toBe(true);
    expect(calls()).toBe(2);
  });

  it('a persistent JWKS outage refuses without crashing and costs ONE fetch per window, not one per request', async () => {
    const auth = await loadAuthWithEnv(OIDC_ONLY);
    (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('jwks down'));
    for (let i = 0; i < 4; i++) expect((await auth.authenticateRequest(bearer(mint(baseClaims())))).ok).toBe(false);
    expect(calls()).toBe(1);
  });

  it('a transient JWKS failure self-heals once the refetch window has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = new Date('2026-09-14T12:00:00Z');
    vi.setSystemTime(t0);
    const auth = await loadAuthWithEnv(OIDC_ONLY);
    (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('blip'));
    expect((await auth.authenticateRequest(bearer(mint(baseClaims())))).ok).toBe(false);
    expect(calls()).toBe(1);
    // Still inside the window: no new attempt, still refused.
    vi.setSystemTime(new Date(t0.getTime() + 30_000));
    expect((await auth.authenticateRequest(bearer(mint(baseClaims())))).ok).toBe(false);
    expect(calls()).toBe(1);
    // Past it: one fetch, and it works.
    vi.setSystemTime(new Date(t0.getTime() + 61_000));
    expect((await auth.authenticateRequest(bearer(mint(baseClaims())))).ok).toBe(true);
    expect(calls()).toBe(2);
  });

  it('serves cached keys through a JWKS outage once the TTL has lapsed (stale beats none)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = new Date('2026-09-14T12:00:00Z');
    vi.setSystemTime(t0);
    const auth = await loadAuthWithEnv(OIDC_ONLY);
    expect((await auth.authenticateRequest(bearer(mint(baseClaims())))).ok).toBe(true);
    // Two hours on: TTL lapsed, refresh attempted and FAILS — the old keys must still verify.
    vi.setSystemTime(new Date(t0.getTime() + 2 * 3_600_000));
    (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('jwks down'));
    expect((await auth.authenticateRequest(bearer(mint(baseClaims())))).ok).toBe(true);
    expect(calls()).toBe(2);
  });

  it('is inert when only partially configured (issuer without audience)', async () => {
    const auth = await loadAuthWithEnv({ ...OIDC_ONLY, WEBCHAT_OIDC_AUDIENCE: '' });
    // Nothing explicit is configured, so the loopback auto-pass applies — proving
    // the token was never consulted (a consulted-and-refused token would 401).
    const r = await auth.authenticateRequest(bearer(mint(baseClaims()), '127.0.0.1'));
    expect(r.ok && r.source).toBe('localhost');
    expect(calls()).toBe(0);
    expect(await auth.hasExplicitAuth()).toBe(false);
  });

  it('counts as an explicit auth method, so OIDC-only does not leave the loopback auto-pass armed', async () => {
    const auth = await loadAuthWithEnv(OIDC_ONLY);
    expect(await auth.hasExplicitAuth()).toBe(true);
    const r = await auth.authenticateRequest(fakeReq({ remoteAddress: '127.0.0.1' }));
    expect(r.ok).toBe(false);
  });

  it('a bad token still lets a trusted proxy header authenticate (fall-through is the designed fallback)', async () => {
    const auth = await loadAuthWithEnv({ ...OIDC_ONLY, WEBCHAT_TRUSTED_PROXY_IPS: '10.0.0.5' });
    const req = fakeReq({
      remoteAddress: '10.0.0.5',
      headers: {
        'x-ms-token-aad-id-token': mint({ ...baseClaims(), exp: nowS() - 9999 }), // lapsed
        'x-ms-client-principal-name': 'Jane.Doe@Example.com',
        'x-ms-client-principal': 'eyJjbGFpbXMiOltdfQ==',
      },
    });
    const r = await auth.authenticateRequest(req);
    expect(r.ok && r.source).toBe('proxy-header');
    expect(r.ok && r.userId).toBe('webchat:jane.doe@example.com'); // same person, same row
  });
  it('names the reason for every refusal, and never the token', async () => {
    const auth = await loadAuthWithEnv(OIDC_ONLY);
    const why = async (tok: string) => {
      const r = await auth.verifyOidcTokenDetailed(tok);
      return r.ok ? 'ok' : r.reason;
    };
    expect(await why('not.a.jwt')).toBe('malformed');
    expect(await why(mint(baseClaims(), { alg: 'none' }))).toBe('alg');
    expect(await why(mint(baseClaims(), { kid: 'retired-key' }))).toBe('unknown-kid');
    expect(await why(mint(baseClaims(), { key: keyB }))).toBe('bad-signature');
    expect(await why(mint({ ...baseClaims(), exp: nowS() - 3 * 86_400 }))).toBe('expired');
    expect(await why(mint({ ...baseClaims(), nbf: nowS() + 600 }))).toBe('not-yet-valid');
    expect(await why(mint({ ...baseClaims(), iss: 'https://login.microsoftonline.com/other/v2.0' }))).toBe('issuer');
    expect(await why(mint({ ...baseClaims(), aud: 'someone-else' }))).toBe('audience');
    const anon = { ...baseClaims() } as Record<string, unknown>;
    delete anon.preferred_username;
    expect(await why(mint(anon))).toBe('no-identity');
    expect(await why(mint(baseClaims()))).toBe('ok');
  });

  it('reports how long an expired token has been dead — the stale-token-store tell', async () => {
    const auth = await loadAuthWithEnv(OIDC_ONLY);
    const r = await auth.verifyOidcTokenDetailed(mint({ ...baseClaims(), exp: nowS() - 3 * 86_400 }));
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('expired');
      expect(r.expiredForS).toBeGreaterThanOrEqual(3 * 86_400 - 5);
    }
  });

  it('is inert-by-reason when not configured', async () => {
    const auth = await loadAuthWithEnv({ ...OIDC_ONLY, WEBCHAT_OIDC_AUDIENCE: '' });
    const r = await auth.verifyOidcTokenDetailed(mint(baseClaims()));
    expect(!r.ok && r.reason).toBe('disabled');
  });
  it('marks a fall-through caused by an EXPIRED token with hint=token-stale, and only then', async () => {
    const auth = await loadAuthWithEnv({ ...OIDC_ONLY, WEBCHAT_TRUSTED_PROXY_IPS: '10.0.0.5' });
    const viaProxy = (token: string) =>
      fakeReq({
        remoteAddress: '10.0.0.5',
        headers: {
          'x-ms-token-aad-id-token': token,
          'x-ms-client-principal-name': 'Jane.Doe@Example.com',
          'x-ms-client-principal': 'eyJjbGFpbXMiOltdfQ==',
        },
      });
    // Expired → the header carries the request → hint set.
    let r = await auth.authenticateRequest(viaProxy(mint({ ...baseClaims(), exp: nowS() - 5 * 3600 })));
    expect(r.ok && r.source).toBe('proxy-header');
    expect(r.ok && r.hint).toBe('token-stale');
    // Fresh → verified → no hint.
    r = await auth.authenticateRequest(viaProxy(mint(baseClaims())));
    expect(r.ok && r.source).toBe('oidc');
    expect(r.ok && r.hint).toBeUndefined();
    // Wrong audience is misconfiguration, not staleness — refreshing would not help, so no hint.
    r = await auth.authenticateRequest(viaProxy(mint({ ...baseClaims(), aud: 'someone-else' })));
    expect(r.ok && r.source).toBe('proxy-header');
    expect(r.ok && r.hint).toBeUndefined();
  });

  it('refuses a token another client obtained for this audience (azp / appid), with /apps/ on', async () => {
    vi.stubEnv('WEBCHAT_APP_PATHS', '1');
    const auth = await loadAuthWithEnv(OIDC_ONLY);
    const tryWith = async (extra: Record<string, unknown>) =>
      (await auth.authenticateRequest(bearer(mint({ ...baseClaims(), ...extra })))).ok;
    expect(await tryWith({})).toBe(true);
    expect(await tryWith({ azp: AUD })).toBe(true);
    expect(await tryWith({ appid: AUD })).toBe(true);
    expect(await tryWith({ azp: 'some-other-client' })).toBe(false);
    expect(await tryWith({ appid: 'some-other-client' })).toBe(false);
    expect(await tryWith({ azp: AUD, appid: 'x' })).toBe(false);
    vi.stubEnv('WEBCHAT_OIDC_ALLOWED_CLIENTS', 'cli-1, cli-2');
    expect(await tryWith({ azp: 'cli-2' })).toBe(true);
  });

  describe('with /apps/ on, without the operator opting in to unsigned headers (the default)', () => {
    beforeEach(() => {
      vi.stubEnv('WEBCHAT_APP_PATHS', '1');
      vi.stubEnv('WEBCHAT_TRUSTED_PROXY_UNSIGNED', '');
    });
    const fromEdge = (headers: Record<string, string>, url = '/api/auth/check') =>
      Object.assign(fakeReq({ remoteAddress: '10.0.0.5', headers }), { url });

    it('takes identity only from the verified EasyAuth id token', async () => {
      const auth = await loadAuthWithEnv({
        ...OIDC_ONLY,
        WEBCHAT_TRUSTED_PROXY_IPS: '10.0.0.5',
        WEBCHAT_TRUSTED_PROXY_HEADER: 'x-forwarded-user',
      });
      const ok = await auth.authenticateRequest(
        fromEdge({ 'x-ms-token-aad-id-token': mint(baseClaims()), 'x-forwarded-user': 'mallory' }),
      );
      expect(ok.ok && ok.source).toBe('oidc');
      expect(ok.ok && ok.userId).toBe('webchat:jane.doe@example.com');
      // The unsigned headers alone name no one: not the generic one, not EasyAuth's principal pair.
      expect((await auth.authenticateRequest(fromEdge({ 'x-forwarded-user': 'mallory' }))).ok).toBe(false);
      expect(
        (
          await auth.authenticateRequest(
            fromEdge({ 'x-ms-client-principal-name': 'mallory@example.com', 'x-ms-client-principal': 'e30=' }),
          )
        ).ok,
      ).toBe(false);
      // A token signed by someone else, or for another app, names no one either.
      expect(
        (await auth.authenticateRequest(fromEdge({ 'x-ms-token-aad-id-token': mint({ ...baseClaims(), aud: 'x' }) })))
          .ok,
      ).toBe(false);
    });

    it('refuses an expired id token with the token-stale hint, so the web app refreshes it', async () => {
      const auth = await loadAuthWithEnv({ ...OIDC_ONLY, WEBCHAT_TRUSTED_PROXY_IPS: '10.0.0.5' });
      const r = await auth.authenticateRequest(
        fromEdge({
          'x-ms-token-aad-id-token': mint({ ...baseClaims(), exp: nowS() - 3600 }),
          'x-ms-client-principal-name': 'Jane.Doe@Example.com',
          'x-ms-client-principal': 'e30=',
        }),
      );
      expect(r).toEqual({ ok: false, reason: 'Unauthorized', hint: 'token-stale' });
    });

    it('never believes a header on a published app’s path, even with the opt-in', async () => {
      vi.stubEnv('WEBCHAT_TRUSTED_PROXY_UNSIGNED', '1');
      const auth = await loadAuthWithEnv({
        ...OIDC_ONLY,
        WEBCHAT_TRUSTED_PROXY_IPS: '10.0.0.5',
        WEBCHAT_TRUSTED_PROXY_HEADER: 'x-forwarded-user',
      });
      for (const url of ['/apps/notes/x', '/ws/apps/notes/~t/s', '/APPS/notes/'])
        expect((await auth.authenticateRequest(fromEdge({ 'x-forwarded-user': 'mallory' }, url))).ok, url).toBe(false);
      expect((await auth.authenticateRequest(fromEdge({ 'x-forwarded-user': 'alice' }, '/api/x'))).ok).toBe(true);
    });
  });
});

describe('OIDC — any provider', () => {
  const ISS = 'https://sso.example.org/realms/main';
  const AUD = 'nanoclaw';
  const JWKS_URI = 'https://sso.example.org/realms/main/certs';
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const b64u = (x: string | Buffer): string => Buffer.from(x).toString('base64url');
  const nowS = () => Math.floor(Date.now() / 1000);
  const claims = (extra: Record<string, unknown> = {}) => ({
    iss: ISS,
    aud: AUD,
    exp: nowS() + 3600,
    sub: 'f3a1',
    email: 'Sam@Example.org',
    email_verified: true,
    preferred_username: 'sammy',
    name: 'Sam',
    ...extra,
  });
  function mint(
    c: Record<string, unknown>,
    alg: 'ES256' | 'RS256' = 'ES256',
    kid = alg === 'ES256' ? 'ec1' : 'rsa1',
  ): string {
    const h = b64u(JSON.stringify({ alg, kid, typ: 'JWT' }));
    const p = b64u(JSON.stringify(c));
    const data = Buffer.from(`${h}.${p}`);
    const sig =
      alg === 'ES256'
        ? cryptoSign('sha256', data, { key: ec.privateKey, dsaEncoding: 'ieee-p1363' })
        : cryptoSign('sha256', data, rsa.privateKey);
    return `${h}.${p}.${b64u(sig)}`;
  }
  const ENV = {
    WEBCHAT_TOKEN: '',
    WEBCHAT_TAILSCALE: '',
    WEBCHAT_TRUSTED_PROXY_IPS: '',
    WEBCHAT_OIDC_PROVIDER: 'other',
    WEBCHAT_OIDC_NAME: 'Keycloak',
    WEBCHAT_OIDC_ISSUER: ISS,
    WEBCHAT_OIDC_AUDIENCE: AUD,
    WEBCHAT_OIDC_JWKS_URI: JWKS_URI,
    WEBCHAT_OIDC_AUTHORIZE_URL: `${ISS}/auth`,
    WEBCHAT_OIDC_TOKEN_URL: `${ISS}/token`,
  };

  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        if (String(url) !== JWKS_URI) throw new Error(`unexpected fetch: ${String(url)}`);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            keys: [
              { ...(ec.publicKey.export({ format: 'jwk' }) as object), kid: 'ec1', use: 'sig' },
              { ...(rsa.publicKey.export({ format: 'jwk' }) as object), kid: 'rsa1', use: 'sig' },
            ],
          }),
        };
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it('verifies ES256 and RS256, and signs in by the verified email', async () => {
    const auth = await loadAuthWithEnv(ENV);
    for (const alg of ['ES256', 'RS256'] as const) {
      const r = await auth.verifyOidcTokenDetailed(mint(claims(), alg));
      expect(r.ok && r.identity).toEqual({ identity: 'Sam@Example.org', displayName: 'Sam' });
    }
    expect(auth.getAuthInfo).toBeDefined();
    expect((await auth.getAuthInfo()).oidcName).toBe('Keycloak');
    expect(auth.oidcLoginEnabled()).toBe(true);
  });

  it('refuses an unverified or missing email — never the free-form preferred_username', async () => {
    const auth = await loadAuthWithEnv(ENV);
    for (const c of [
      claims({ email_verified: false }),
      claims({ email_verified: undefined }),
      claims({ email: undefined }),
    ]) {
      const r = await auth.verifyOidcTokenDetailed(mint(c));
      expect(!r.ok && r.reason).toBe('no-identity');
    }
    // Some providers send the flag as a string.
    expect((await auth.verifyOidcTokenDetailed(mint(claims({ email_verified: 'true' })))).ok).toBe(true);
  });

  it("pins the algorithm to the key's type: an ES256 header on an RSA key is refused", async () => {
    const auth = await loadAuthWithEnv(ENV);
    const t = mint(claims(), 'RS256');
    const [, p, s] = t.split('.');
    const forged = `${b64u(JSON.stringify({ alg: 'ES256', kid: 'rsa1' }))}.${p}.${s}`;
    const r = await auth.verifyOidcTokenDetailed(forged);
    expect(!r.ok && r.reason).toBe('alg');
  });
});

describe('Tailscale and the trusted proxy apply without a restart', () => {
  it('reads WEBCHAT_TRUSTED_PROXY_* and WEBCHAT_TAILSCALE on every request', async () => {
    const auth = await loadAuthWithEnv({ WEBCHAT_TOKEN: '', WEBCHAT_TAILSCALE: '', WEBCHAT_TRUSTED_PROXY_IPS: '' });
    const viaProxy = fakeReq({ remoteAddress: '10.0.0.5', headers: { 'x-auth-user': 'kim@example.org' } });
    expect((await auth.authenticateRequest(viaProxy)).ok).toBe(false);
    vi.stubEnv('WEBCHAT_TRUSTED_PROXY_IPS', '10.0.0.0/24');
    vi.stubEnv('WEBCHAT_TRUSTED_PROXY_HEADER', 'x-auth-user');
    const r = await auth.authenticateRequest(viaProxy);
    expect(r.ok && r.userId).toBe('webchat:kim@example.org');
    expect((await auth.getAuthInfo()).methods.proxy).toBe(true);
    vi.stubEnv('WEBCHAT_TRUSTED_PROXY_IPS', '');
    expect((await auth.authenticateRequest(viaProxy)).ok).toBe(false);
    expect((await auth.getAuthInfo()).methods.tailscale).toBe(false);
    vi.stubEnv('WEBCHAT_TAILSCALE', 'true');
    expect((await auth.getAuthInfo()).methods.tailscale).toBe(true);
  });
});

describe('Cloudflare Access: the assertion is verified when configured', () => {
  const TEAM = 'myteam.cloudflareaccess.com';
  const ISS = `https://${TEAM}`;
  const AUD = 'cf-app-aud-tag';
  const CERTS = `${ISS}/cdn-cgi/access/certs`;
  const KID = 'cf-kid-1';
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const b64u = (x: string | Buffer): string => Buffer.from(x).toString('base64url');
  const nowS = () => Math.floor(Date.now() / 1000);
  const claims = (over: Record<string, unknown> = {}) => ({
    iss: ISS,
    aud: [AUD],
    exp: nowS() + 600,
    email: 'dave@example.com',
    ...over,
  });
  const mint = (c: Record<string, unknown>, signer = key): string => {
    const h = b64u(JSON.stringify({ alg: 'RS256', kid: KID, typ: 'JWT' }));
    const p = b64u(JSON.stringify(c));
    return `${h}.${p}.${b64u(cryptoSign('sha256', Buffer.from(`${h}.${p}`), signer.privateKey))}`;
  };
  const ENV = {
    WEBCHAT_TOKEN: '',
    WEBCHAT_TAILSCALE: '',
    WEBCHAT_TRUSTED_PROXY_IPS: '10.0.0.5',
    WEBCHAT_CF_ACCESS_TEAM_DOMAIN: TEAM,
    WEBCHAT_CF_ACCESS_AUD: AUD,
  };
  const cfReq = (email: string, assertion: string) =>
    fakeReq({
      remoteAddress: '10.0.0.5',
      headers: { 'cf-access-authenticated-user-email': email, 'cf-access-jwt-assertion': assertion },
    });

  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        if (String(url) !== CERTS) throw new Error(`unexpected fetch: ${String(url)}`);
        const jwk = { ...(key.publicKey.export({ format: 'jwk' }) as object), kid: KID, alg: 'RS256', use: 'sig' };
        return { ok: true, status: 200, json: async () => ({ keys: [jwk] }) };
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it('accepts a valid assertion and takes the identity from the token', async () => {
    const auth = await loadAuthWithEnv(ENV);
    const r = await auth.authenticateRequest(cfReq('dave@example.com', mint(claims())));
    expect(r.ok && r.userId).toBe('webchat:dave@example.com');
  });

  it('refuses a forged assertion (wrong key), whatever the email header says', async () => {
    const auth = await loadAuthWithEnv(ENV);
    const r = await auth.authenticateRequest(cfReq('dave@example.com', mint(claims(), other)));
    expect(r.ok).toBe(false);
  });

  it('refuses the old "any non-empty assertion" bypass', async () => {
    const auth = await loadAuthWithEnv(ENV);
    const r = await auth.authenticateRequest(cfReq('dave@example.com', 'header.payload.sig'));
    expect(r.ok).toBe(false);
  });

  it('refuses a token for another Access application or team', async () => {
    const auth = await loadAuthWithEnv(ENV);
    expect((await auth.authenticateRequest(cfReq('dave@example.com', mint(claims({ aud: ['other-app'] }))))).ok).toBe(
      false,
    );
    expect(
      (
        await auth.authenticateRequest(
          cfReq('dave@example.com', mint(claims({ iss: 'https://evil.cloudflareaccess.com' }))),
        )
      ).ok,
    ).toBe(false);
  });

  it('refuses an expired token', async () => {
    const auth = await loadAuthWithEnv(ENV);
    const r = await auth.authenticateRequest(cfReq('dave@example.com', mint(claims({ exp: nowS() - 3600 }))));
    expect(r.ok).toBe(false);
  });

  it('refuses when the email header names someone other than the token', async () => {
    const auth = await loadAuthWithEnv(ENV);
    const r = await auth.authenticateRequest(cfReq('admin@example.com', mint(claims())));
    expect(r.ok).toBe(false);
  });

  it('with the settings, the unsigned Azure EasyAuth pair cannot stand in for a verified token', async () => {
    const auth = await loadAuthWithEnv(ENV);
    const r = await auth.authenticateRequest(
      fakeReq({
        remoteAddress: '10.0.0.5',
        headers: { 'x-ms-client-principal-name': 'admin@example.com', 'x-ms-client-principal': 'e30=' },
      }),
    );
    expect(r.ok).toBe(false);
  });

  it('with the settings, the generic proxy header cannot stand in for a verified token', async () => {
    const auth = await loadAuthWithEnv(ENV);
    const r = await auth.authenticateRequest(
      fakeReq({ remoteAddress: '10.0.0.5', headers: { 'x-forwarded-user': 'admin@example.com' } }),
    );
    expect(r.ok).toBe(false);
  });

  it('without the settings, the Azure pair and the generic header still work', async () => {
    const auth = await loadAuthWithEnv({ ...ENV, WEBCHAT_CF_ACCESS_TEAM_DOMAIN: '', WEBCHAT_CF_ACCESS_AUD: '' });
    const azure = await auth.authenticateRequest(
      fakeReq({
        remoteAddress: '10.0.0.5',
        headers: { 'x-ms-client-principal-name': 'erin@example.com', 'x-ms-client-principal': 'e30=' },
      }),
    );
    expect(azure.ok && azure.userId).toBe('webchat:erin@example.com');
    const generic = await auth.authenticateRequest(
      fakeReq({ remoteAddress: '10.0.0.5', headers: { 'x-forwarded-user': 'frank' } }),
    );
    expect(generic.ok && generic.userId).toBe('webchat:frank');
  });

  it('without the settings, the header pair is trusted as before', async () => {
    const auth = await loadAuthWithEnv({ ...ENV, WEBCHAT_CF_ACCESS_TEAM_DOMAIN: '', WEBCHAT_CF_ACCESS_AUD: '' });
    const r = await auth.authenticateRequest(cfReq('dave@example.com', 'header.payload.sig'));
    expect(r.ok && r.userId).toBe('webchat:dave@example.com');
  });

  it('cfAccessCfg accepts a team domain with or without scheme and slash', async () => {
    const auth = await loadAuthWithEnv(ENV);
    const c = auth.cfAccessCfg({
      WEBCHAT_CF_ACCESS_TEAM_DOMAIN: 'https://myteam.cloudflareaccess.com/',
      WEBCHAT_CF_ACCESS_AUD: 'a',
    });
    expect(c).toEqual({ enabled: true, issuer: ISS, audience: 'a', jwksUri: CERTS });
  });
});

describe('trusted-proxy entries', () => {
  it('refuses a /0 entry, which would trust every address', async () => {
    const auth = await import('./auth.js');
    expect(auth.parseProxyEntry('0.0.0.0/0')).toBeNull();
    expect(auth.parseProxyEntry('::/0')).toBeNull();
    expect(auth.isTrustedProxyIp('203.0.113.9', ['0.0.0.0/0'])).toBe(false);
    expect(auth.parseProxyEntry('10.0.0.0/8')).toEqual({ address: '10.0.0.0', prefix: 8, family: 'ipv4' });
  });
});
