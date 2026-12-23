/**
 * Edge-cookies mode: the shim sends every same-app request as a CORS-simple
 * one (no preflight for the front door to refuse), carrying the real method,
 * content type and app headers in ?__nc=. Run against a stub window.
 */
import vm from 'vm';
import { describe, expect, it } from 'vitest';

import { SHIM_JS, readEnvelope } from './paths.js';

type Call = { url: string; init: RequestInit & { headers?: unknown } };

function page(cred = true) {
  const calls: Call[] = [];
  const xhrs: Array<{ opened: unknown[][]; headers: string[][]; body: unknown; withCredentials: boolean }> = [];
  const beacons: Array<{ url: string; data: unknown }> = [];
  class XHR {
    rec = { opened: [] as unknown[][], headers: [] as string[][], body: undefined as unknown, withCredentials: false };
    constructor() {
      xhrs.push(this.rec);
    }
    set withCredentials(v: boolean) {
      this.rec.withCredentials = v;
    }
    open(...a: unknown[]) {
      this.rec.opened.push(a);
      this.rec.headers = [];
    }
    setRequestHeader(k: string, v: string) {
      this.rec.headers.push([k, v]);
    }
    send(b: unknown) {
      this.rec.body = b;
    }
  }
  const w: Record<string, unknown> = {
    location: { href: 'https://chat.example/apps/notes/~t/board', host: 'chat.example', protocol: 'https:' },
    document: { cookie: '' },
    localStorage: { length: 0 },
    sessionStorage: { length: 0 },
    navigator: { sendBeacon: (url: string, data: unknown) => (beacons.push({ url, data }), true) },
    fetch: async (i: unknown, o: RequestInit) => {
      if (i instanceof Request) calls.push({ url: i.url, init: { method: i.method, headers: [...i.headers] } });
      else calls.push({ url: String(i), init: o ?? {} });
      return new Response('ok');
    },
    XMLHttpRequest: XHR,
    Request,
    Headers,
    Blob,
    URL,
    Object,
    JSON,
    Array,
    String,
    btoa,
  };
  w.window = w;
  vm.runInNewContext(
    SHIM_JS.replace('__PREFIX__', JSON.stringify('/apps/notes/~t/'))
      .replace('__BARE__', JSON.stringify('/apps/notes/'))
      .replace('__CRED__', String(cred)),
    w,
  );
  return { w: w as any, calls, xhrs, beacons };
}

const env = (url: string) => {
  const q = new URL(url).searchParams.get('__nc');
  return q ? JSON.parse(Buffer.from(q, 'base64url').toString()) : null;
};
const hdrs = (h: unknown): Record<string, string> =>
  Object.fromEntries(new Headers(h as ConstructorParameters<typeof Headers>[0]));

describe('shim: preflight-free writes (edge-cookies mode)', () => {
  it('sends a JSON POST as text/plain with the real type in the envelope', async () => {
    const { w, calls } = page();
    await w.fetch('/api/major-issues', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-XSRF-Token': 'x1', 'X-Tracking': 'dropped' },
      body: '{"a":1}',
    });
    const c = calls[0];
    expect(c.url).toMatch(/^https:\/\/chat\.example\/apps\/notes\/~t\/api\/major-issues\?__nc=/);
    expect(c.init.method).toBe('POST');
    expect(hdrs(c.init.headers)).toEqual({ 'content-type': 'text/plain;charset=UTF-8' });
    expect(c.init.body).toBe('{"a":1}');
    expect(c.init.credentials).toBe('include');
    expect(c.init.referrerPolicy).toBe('strict-origin');
    expect(env(c.url)).toEqual({ m: 'POST', h: { 'content-type': 'application/json', 'x-xsrf-token': 'x1' } });
  });

  it('carries PUT, PATCH and DELETE as POST; a GET with a header stays a GET', async () => {
    const { w, calls } = page();
    await w.fetch('/x?a=1', { method: 'put', body: 'b', headers: { 'content-type': 'application/json' } });
    await w.fetch('/x', { method: 'DELETE' });
    await w.fetch('/x', { headers: { Authorization: 'Bearer a' } });
    expect(calls.map((c) => c.init.method)).toEqual(['POST', 'POST', 'GET']);
    expect(calls[0].url).toMatch(/\/x\?a=1&__nc=/);
    expect(env(calls[0].url).m).toBe('PUT');
    expect(env(calls[1].url)).toEqual({ m: 'DELETE', h: {} });
    expect(env(calls[2].url)).toEqual({ m: 'GET', h: { authorization: 'Bearer a' } });
    expect(calls[2].init.body).toBeUndefined();
  });

  it('leaves simple requests, FormData and other hosts alone', async () => {
    const { w, calls } = page();
    await w.fetch('/x', { method: 'POST', body: new URLSearchParams('a=1') });
    await w.fetch('/x', { method: 'POST', body: new FormData() });
    await w.fetch('/x', { headers: { Accept: 'application/json, text/plain, */*' } });
    await w.fetch('https://other.example/x', { method: 'PUT', headers: { 'content-type': 'application/json' } });
    await w.fetch('/apps/other/~u/x', { method: 'PUT' });
    expect(calls.every((c) => !c.url.includes('__nc'))).toBe(true);
    expect(calls[3].init.credentials).toBeUndefined();
  });

  it('carries a Blob’s own type', async () => {
    const { w, calls } = page();
    const b = new Blob(['{}'], { type: 'application/json' });
    await w.fetch('/x', { method: 'POST', body: b });
    expect(hdrs(calls[0].init.headers)['content-type']).toBe('text/plain;charset=UTF-8');
    expect(env(calls[0].url).h['content-type']).toBe('application/json');
    expect(calls[0].init.body).toBe(b);
  });

  it('handles Request objects', async () => {
    const { w, calls } = page();
    await w.fetch(
      new Request('https://chat.example/apps/notes/~t/x', {
        method: 'PATCH',
        body: '{"p":1}',
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(calls[0].init.method).toBe('POST');
    expect(env(calls[0].url)).toEqual({ m: 'PATCH', h: { 'content-type': 'application/json' } });
    expect(Buffer.from(calls[0].init.body as ArrayBuffer).toString()).toBe('{"p":1}');
  });

  it('reshapes XHR (axios) at send', () => {
    const { w, xhrs } = page();
    const x = new w.XMLHttpRequest();
    x.open('PUT', '/api/major-issues/7', true);
    x.setRequestHeader('Accept', 'application/json, text/plain, */*');
    x.setRequestHeader('Content-Type', 'application/json');
    x.send('{"a":2}');
    const r = xhrs[0];
    const last = r.opened.at(-1)!;
    expect(last[0]).toBe('POST');
    expect(String(last[1])).toMatch(/\/apps\/notes\/~t\/api\/major-issues\/7\?__nc=/);
    expect(env(String(last[1]))).toEqual({ m: 'PUT', h: { 'content-type': 'application/json' } });
    expect(r.headers).toEqual([
      ['accept', 'application/json, text/plain, */*'],
      ['content-type', 'text/plain;charset=UTF-8'],
    ]);
    expect(r.body).toBe('{"a":2}');
    expect(r.withCredentials).toBe(true);
    // A simple one goes as it was.
    const y = new w.XMLHttpRequest();
    y.open('POST', '/f');
    y.setRequestHeader('Content-Type', 'application/x-www-form-urlencoded');
    y.send('a=1');
    expect(xhrs[1].opened).toHaveLength(1);
    expect(xhrs[1].headers).toEqual([['Content-Type', 'application/x-www-form-urlencoded']]);
  });

  it('gives a beacon a simple type', () => {
    const { w, beacons } = page();
    w.navigator.sendBeacon('/log', new Blob(['{}'], { type: 'application/json' }));
    expect(env(beacons[0].url)).toEqual({ m: 'POST', h: { 'content-type': 'application/json' } });
    expect((beacons[0].data as Blob).type).toBe('text/plain;charset=utf-8');
  });

  it('is off outside edge-cookies mode', async () => {
    const { w, calls } = page(false);
    await w.fetch('/x', { method: 'PUT', headers: { 'content-type': 'application/json' } });
    expect(calls[0].url).not.toContain('__nc');
    expect(calls[0].init.method).toBe('PUT');
  });
});

describe('readEnvelope', () => {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  it('unwraps a valid one and strips it from the query', () => {
    expect(
      readEnvelope(`?a=1&__nc=${enc({ m: 'PUT', h: { 'content-type': 'application/json' } })}&b=2`, 'POST'),
    ).toEqual({ ok: true, method: 'PUT', headers: { 'content-type': 'application/json' }, query: '?a=1&b=2' });
    expect(readEnvelope(`?__nc=${enc({ m: 'GET', h: { authorization: 'Bearer x' } })}`, 'GET')).toEqual({
      ok: true,
      method: 'GET',
      headers: { authorization: 'Bearer x' },
      query: '',
    });
    expect(readEnvelope('?a=1', 'POST')).toBeNull();
    expect(readEnvelope('?x__nc=1', 'POST')).toBeNull();
  });

  it('refuses malformed and malicious ones', () => {
    const bad = [
      [`?__nc=${enc({ m: 'PUT' })}&__nc=${enc({ m: 'PUT' })}`, 'POST'],
      ['?__nc=', 'POST'],
      ['?__nc=%7B%7D', 'POST'],
      ['?__nc=' + 'A'.repeat(9000), 'POST'],
      [`?__nc=${Buffer.from('not json').toString('base64url')}`, 'POST'],
      [`?__nc=${enc([1])}`, 'POST'],
      [`?__nc=${enc({ m: 'CONNECT' })}`, 'POST'],
      [`?__nc=${enc({ m: 'OPTIONS' })}`, 'POST'],
      [`?__nc=${enc({ m: 'put' })}`, 'POST'],
      [`?__nc=${enc({ m: 'PUT', x: 1 })}`, 'POST'],
      [`?__nc=${enc({ m: 'PUT', h: { cookie: 'sid=1' } })}`, 'POST'],
      [`?__nc=${enc({ m: 'PUT', h: { host: 'evil' } })}`, 'POST'],
      [`?__nc=${enc({ m: 'PUT', h: { 'x-forwarded-user': 'admin' } })}`, 'POST'],
      [`?__nc=${enc({ m: 'PUT', h: { 'content-length': '5' } })}`, 'POST'],
      [`?__nc=${enc({ m: 'PUT', h: { 'Content-Type': 'a/b' } })}`, 'POST'],
      [`?__nc=${enc({ m: 'PUT', h: { 'content-type': 'a\r\nx-evil: 1' } })}`, 'POST'],
      [`?__nc=${enc({ m: 'PUT', h: { accept: 'é' } })}`, 'POST'],
      [`?__nc=${enc({ m: 'PUT', h: { accept: 1 } })}`, 'POST'],
      [`?__nc=${enc({ m: 'PUT', h: [] })}`, 'POST'],
      [`?__nc=${enc({ m: 'PUT' })}`, 'GET'],
      [`?__nc=${enc({ m: 'PUT' })}`, 'PUT'],
      [`?__nc=${enc({ m: 'GET' })}`, 'HEAD'],
      [`?__nc=${enc({ m: 'HEAD' })}`, 'POST'],
    ] as const;
    for (const [q, m] of bad) expect(readEnvelope(q, m), q.slice(0, 60)).toEqual({ ok: false });
  });
});
