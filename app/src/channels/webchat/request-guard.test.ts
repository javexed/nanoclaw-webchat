import type { IncomingMessage } from 'http';
import os from 'os';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./tailscale-serve.js', () => ({
  getTailscaleServeState: async () => ({ available: true, active: true, url: 'https://node-1.example.ts.net' }),
}));

const {
  __resetRequestGuardForTest,
  actionAllowed,
  apiReadAllowed,
  hostAllowed,
  nonCanonicalPath,
  originAllowed,
  redactAppToken,
} = await import('./request-guard.js');
const { safeNext } = await import('./oidc-login.js');

const req = (headers: Record<string, string>, method = 'GET'): IncomingMessage =>
  ({ headers, method, socket: { remoteAddress: '127.0.0.1' } }) as unknown as IncomingMessage;

beforeEach(() => __resetRequestGuardForTest());

describe('hostAllowed', () => {
  it("accepts this server's own names and any IP literal", async () => {
    for (const host of [
      'localhost:3100',
      '127.0.0.1:3100',
      '[::1]:3100',
      '10.0.0.5:3100',
      `${os.hostname()}:3100`,
      'node-1.example.ts.net',
      'node-1:3100',
    ])
      expect(await hostAllowed(req({ host }), {}), host).toBe(true);
  });

  it('refuses a name that only points here (DNS rebinding)', async () => {
    expect(await hostAllowed(req({ host: 'attacker.example:3100' }), {})).toBe(false);
    expect(await hostAllowed(req({ host: 'other-node.example.ts.net' }), {})).toBe(false);
    expect(await hostAllowed(req({}), {})).toBe(false);
  });

  it('takes WEBCHAT_PUBLIC_URL and WEBCHAT_ALLOWED_HOSTS, and * turns it off', async () => {
    const env = { WEBCHAT_PUBLIC_URL: 'https://chat.example.com', WEBCHAT_ALLOWED_HOSTS: 'tunnel.example.org' };
    expect(await hostAllowed(req({ host: 'chat.example.com' }), env)).toBe(true);
    expect(await hostAllowed(req({ host: 'tunnel.example.org' }), env)).toBe(true);
    expect(await hostAllowed(req({ host: 'attacker.example' }), env)).toBe(false);
    expect(await hostAllowed(req({ host: 'attacker.example' }), { WEBCHAT_ALLOWED_HOSTS: '*' })).toBe(true);
  });
});

describe('originAllowed', () => {
  it('accepts no Origin, and one matching the Host or the forwarded host', () => {
    expect(originAllowed(req({ host: 'localhost:3100' }))).toBe(true);
    expect(originAllowed(req({ host: 'localhost:3100', origin: 'http://localhost:3100' }))).toBe(true);
    expect(
      originAllowed(
        req({ host: '127.0.0.1:3100', origin: 'https://chat.example.com', 'x-forwarded-host': 'chat.example.com' }),
      ),
    ).toBe(true);
  });

  it('refuses a cross-site Origin', () => {
    expect(originAllowed(req({ host: '127.0.0.1:3100', origin: 'https://attacker.example' }))).toBe(false);
    expect(originAllowed(req({ host: '127.0.0.1:3100', origin: 'null' }))).toBe(false);
  });
});

describe('actionAllowed', () => {
  const host = 'node-1.example.ts.net';
  const self = `https://${host}`;

  it('lets reads through from anywhere (other checks guard them)', () => {
    for (const m of ['GET', 'HEAD', 'OPTIONS'])
      expect(actionAllowed(req({ host, origin: `${self}:9001`, 'sec-fetch-site': 'same-site' }, m)), m).toBe(true);
  });

  it('accepts an action from this page, or from a client that is not a browser', () => {
    expect(actionAllowed(req({ host, origin: self, 'sec-fetch-site': 'same-origin' }, 'POST'))).toBe(true);
    expect(actionAllowed(req({ host }, 'POST'))).toBe(true);
    expect(actionAllowed(req({ host, 'sec-fetch-site': 'none' }, 'DELETE'))).toBe(true);
  });

  it('refuses an action from an app on another port of the same name', () => {
    expect(actionAllowed(req({ host, origin: `${self}:9001`, 'sec-fetch-site': 'same-site' }, 'POST'))).toBe(false);
    // An older browser that sends Origin but no Sec-Fetch-*.
    expect(actionAllowed(req({ host, origin: `${self}:9001` }, 'PUT'))).toBe(false);
  });

  it('refuses an action from a sibling name, another site, or an opaque origin', () => {
    expect(
      actionAllowed(req({ host, origin: 'https://app.example.ts.net', 'sec-fetch-site': 'same-site' }, 'POST')),
    ).toBe(false);
    expect(actionAllowed(req({ host, 'sec-fetch-site': 'cross-site' }, 'POST'))).toBe(false);
    expect(actionAllowed(req({ host, origin: 'null' }, 'POST'))).toBe(false);
  });
});

describe('apiReadAllowed', () => {
  it('refuses an opaque page and another site’s script, reads included', () => {
    expect(apiReadAllowed(req({ origin: 'null' }))).toBe(false);
    expect(apiReadAllowed(req({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' }))).toBe(false);
    expect(apiReadAllowed(req({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' }))).toBe(false);
  });
  it('allows its own pages, non-browsers, and page loads from elsewhere', () => {
    expect(apiReadAllowed(req({}))).toBe(true);
    expect(apiReadAllowed(req({ 'sec-fetch-site': 'same-origin', origin: 'https://nc.example' }))).toBe(true);
    expect(apiReadAllowed(req({ 'sec-fetch-site': 'same-site' }))).toBe(true);
    expect(apiReadAllowed(req({ 'sec-fetch-site': 'none' }))).toBe(true);
    expect(apiReadAllowed(req({ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }))).toBe(true);
  });
});

describe('nonCanonicalPath', () => {
  it.each([
    // The review's cases: each passes a raw-text /apps/ match yet resolves elsewhere.
    '/APPS/../api/auth/check',
    '/apps\\..\\api/auth/check',
    '//apps/../api/auth/check',
    '/ws/apps/x/../../api/auth/check',
    '/apps/notes/%2e%2e/%2E%2E/api/auth/check',
    '/apps/notes/%2f..%2fapi',
    '/apps/notes/%5c',
    '/apps/notes/a%00',
    '/apps/./notes/',
    '/Apps/notes/',
    '/WS/apps/notes/x',
    '/ws/APPS/notes/x',
    '/App-Open/notes/',
    '/api/../apps/notes/',
    '/api//rooms',
    '/%61pps/notes/',
    '/%41PPS/notes/',
    '/apps/notes%2D1/',
    '/apps/notes/%5F',
    '/api/x%7e',
    '/api/%30',
    '/apps./notes/',
    '/apps/notes/x./y',
    'http://evil.example/api/auth/check',
    '*',
    '/a b',
  ])('refuses %s', (p) => expect(nonCanonicalPath(p)).toBe(true));

  it('allows every ordinary path, and leaves the query alone', () => {
    for (const p of [
      '/',
      '/app.js',
      '/api/rooms/r%3A1/messages?before=..%2F..',
      '/api/models/abc-123',
      '/ws',
      '/apps/notes/~abc/x.v1.js',
      '/app-open/notes/a?next=//x',
      '/API/x',
      '/.auth/refresh',
    ])
      expect(nonCanonicalPath(p), p).toBe(false);
  });
});

describe('safeNext (sign-in return)', () => {
  it('returns to a published app’s way in, and nowhere else', () => {
    expect(safeNext('/app-open/notes/page?x=1')).toBe('/app-open/notes/page?x=1');
    expect(safeNext('/app-open/notes')).toBe('/app-open/notes');
    for (const bad of [
      '//evil.example/',
      '/auth/gateway/start?r=1',
      'https://evil.example/',
      '/app-open/notes/../../api',
      '/app-open/notes/%2e%2e/x',
      '/app-open/notes//evil.example',
      '/app-open/Notes/',
      '/apps/notes/',
      '/api/auth/check',
    ])
      expect(safeNext(bad), bad).toBeUndefined();
  });
});

describe('redactAppToken', () => {
  it('keeps app tokens out of log lines', () => {
    const t = 'A'.repeat(60);
    expect(redactAppToken(`/apps/notes/~${t}/page`)).toBe('/apps/notes/~…/page');
    expect(redactAppToken(`/ws/apps/notes/~${t}/sock?x=1`)).toBe('/ws/apps/notes/~…/sock?x=1');
    expect(redactAppToken('/api/rooms/~x')).toBe('/api/rooms/~x');
  });
});
