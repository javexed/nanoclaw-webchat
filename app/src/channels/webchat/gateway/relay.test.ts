/** The save relay's page (relay.ts): what its script accepts and sends, and what it may reach. */
import { createHash } from 'crypto';
import vm from 'vm';
import { describe, expect, it } from 'vitest';

import { appPage, appPageCsp, FRAME_JS } from './app-bar.js';
import { appRelayOn, WRAPPER_JS } from './relay.js';

const B = '/apps/notes/~tok/';
const O = 'https://nc.example';

function page(script = WRAPPER_JS) {
  let onMessage: (ev: unknown) => void = () => undefined;
  const sent: Array<{ url: string; init: RequestInit & { headers: Record<string, string> } }> = [];
  const addresses: string[] = [];
  const frame = {
    dataset: { base: B, entry: '/app-open/notes', src: `${B}x` },
    contentWindow: {},
    addEventListener: () => undefined,
    src: '',
  };
  const answer = {
    type: 'basic',
    url: `${O}${B}save`,
    status: 201,
    statusText: 'Created',
    redirected: false,
    headers: new Headers({ 'content-type': 'application/json', 'x-ms-client-principal': 'p', 'www-authenticate': 'x' }),
    arrayBuffer: async () => new ArrayBuffer(2),
  };
  vm.runInNewContext(script, {
    document: { querySelector: () => frame },
    addEventListener: (_t: string, f: typeof onMessage) => (onMessage = f),
    location: { origin: O, hash: '#h' },
    history: { replaceState: (_a: unknown, _b: unknown, u: string) => addresses.push(u) },
    fetch: async (url: string, init: never) => (sent.push({ url, init }), answer),
    URL,
    ArrayBuffer,
    AbortController,
  });
  const post = async (data: unknown, over: Record<string, unknown> = {}) => {
    const got: Array<Record<string, unknown>> = [];
    const port = { postMessage: (m: Record<string, unknown>) => got.push(m) };
    onMessage({ source: frame.contentWindow, origin: 'null', data, ports: [port], ...over });
    await new Promise((r) => setTimeout(r, 5));
    return got;
  };
  const save = (over: Record<string, unknown> = {}) => ({
    nc: 'save',
    k: B,
    u: `${O}${B}save?a=1`,
    h: [['content-type', 'text/plain']],
    b: new ArrayBuffer(3),
    ...over,
  });
  return { post, save, sent, addresses, frame, answer };
}

describe('the save relay’s page', () => {
  it('is off unless both settings are on', () => {
    expect(appRelayOn({})).toBe(false);
    expect(appRelayOn({ WEBCHAT_APP_PATHS_RELAY: '1' })).toBe(false);
    expect(appRelayOn({ WEBCHAT_APP_PATHS_EDGE_COOKIES: '1' })).toBe(false);
    expect(appRelayOn({ WEBCHAT_APP_PATHS_RELAY: '1', WEBCHAT_APP_PATHS_EDGE_COOKIES: '1' })).toBe(true);
  });

  it('sends the app’s write to its own path and returns bytes and a few headers', async () => {
    const p = page();
    expect(p.frame.src).toBe(`${B}x#h`);
    const [a] = await p.post(p.save());
    expect(p.sent).toHaveLength(1);
    expect(p.sent[0].url).toBe(`${B}save?a=1`);
    expect(p.sent[0].init).toMatchObject({
      method: 'POST',
      mode: 'same-origin',
      headers: { 'content-type': 'text/plain' },
    });
    expect(a).toMatchObject({ s: 201, u: `${O}${B}save` });
    expect(JSON.stringify(a.h)).toBe('[["content-type","application/json"]]');
  });

  it('listens only to its own frame, in an opaque origin, that knows the app’s token', async () => {
    const p = page();
    expect(await p.post(p.save(), { source: {} })).toEqual([]);
    expect(await p.post(p.save(), { origin: O })).toEqual([]);
    expect(await p.post(p.save(), { origin: 'https://evil.example' })).toEqual([]);
    for (const k of [undefined, '', '/apps/notes/', '/apps/other/~tok/'])
      expect(await p.post(p.save({ k }))).toEqual([]);
    expect(p.sent).toEqual([]);
  });

  it('refuses every address but the app’s', async () => {
    const p = page();
    for (const u of [
      `${O}/api/rooms`,
      `${O}/apps/other/~tok/save`,
      `${O}/apps/notes/~other/save`,
      `${O}/apps/notes/save`,
      `${O}${B}../../../api/rooms`,
      `${O}${B}%2e%2e/%2e%2e/api`,
      `${O}${B}a%2f..%2fb`,
      `${O}${B}a%5cb`,
      `${O}${B}a\\b`,
      `${O}${B}save#x`,
      `https://evil.example${B}save`,
      `https://u:p@nc.example${B}save`,
      `//nc.example${B}save`,
      `${B}save`,
      '/app-open/notes/ack',
      7,
      null,
    ])
      expect(await p.post(p.save({ u }))).toEqual([{ e: 1 }]);
    expect(p.sent).toEqual([]);
  });

  it('refuses other headers and bodies that are not bytes', async () => {
    const p = page();
    for (const h of [
      [['cookie', 'a']],
      [['x-ms-client-principal', 'a']],
      [['authorization', 'a']],
      [['accept', 'a\nb']],
      'x',
    ])
      expect(await p.post(p.save({ h }))).toEqual([{ e: 1 }]);
    expect(await p.post(p.save({ b: 'text' }))).toEqual([{ e: 1 }]);
    expect(p.sent).toEqual([]);
  });

  it('drops an answer that came from anywhere but the app', async () => {
    const p = page();
    for (const url of [`${O}/app-open/notes/`, `${O}/api/rooms`]) {
      p.answer.url = url;
      expect(await p.post(p.save())).toEqual([{ e: 1 }]);
    }
    p.answer.url = `${O}${B}`;
    p.answer.type = 'opaqueredirect';
    expect(await p.post(p.save())).toEqual([{ e: 1 }]);
  });

  it('shows where the app is, under its own address only', async () => {
    const p = page();
    for (const at of ['//evil', '/../x', '/~sandbox', 'https://evil.example/', '/a%2fb', '/a b', 5])
      await p.post({ nc: 'at', k: B, p: at });
    expect(p.addresses).toEqual([]);
    await p.post({ nc: 'at', k: B, p: '/board?x=1#y' });
    expect(p.addresses).toEqual(['/app-open/notes/board?x=1#y']);
  });

  it('runs only its own scripts, reaches only the app’s path, and escapes what it is given', () => {
    const hash = (x: string) => createHash('sha256').update(x).digest('base64');
    const csp = appPageCsp(O, 'notes', 'relay');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain(`connect-src ${O}/apps/notes/;`);
    expect(csp).toContain(`frame-src ${O}/apps/notes/;`);
    expect(csp).toContain(hash(WRAPPER_JS));
    expect(csp).not.toContain(hash(FRAME_JS));
    expect(csp).not.toMatch(/unsafe|\*/);
    // No relay: the page reaches nothing.
    const bare = appPageCsp(O, 'notes', 'frame');
    expect(bare).toContain("connect-src 'none';");
    expect(bare).toContain(hash(FRAME_JS));
    expect(bare).not.toContain(hash(WRAPPER_JS));
    for (const relay of [true, false]) {
      const html = appPage({
        name: 'notes',
        base: '/apps/notes/~t',
        rest: '/"><script>x',
        sandbox: 'allow-scripts',
        relay,
      });
      expect(html).not.toContain('"><script>x');
      expect(html).not.toContain('~sandbox');
      expect(html.includes(WRAPPER_JS)).toBe(relay);
      expect(html.includes(FRAME_JS)).toBe(!relay);
    }
  });

  it('without the relay, the page follows where the app is and sends nothing for it', async () => {
    const p = page(FRAME_JS);
    expect(p.frame.src).toBe(`${B}x#h`);
    expect(await p.post(p.save())).toEqual([]);
    expect(p.sent).toEqual([]);
    for (const at of ['//evil', '/../x', '/~sandbox', '/a%2fb']) await p.post({ nc: 'at', k: B, p: at });
    await p.post({ nc: 'at', k: B, p: '/board' }, { origin: 'https://nc.example' });
    await p.post({ nc: 'at', k: 'other', p: '/board' });
    expect(p.addresses).toEqual([]);
    await p.post({ nc: 'at', k: B, p: '/board?x=1' });
    expect(p.addresses).toEqual(['/app-open/notes/board?x=1']);
    expect(FRAME_JS).not.toMatch(/fetch|postMessage/);
  });

  it('NanoClaw’s own pages are out of the relay’s reach', async () => {
    const p = page();
    expect(await p.post(p.save({ u: `${O}/app-open/notes/~sandbox` }))).toEqual([{ e: 1 }]);
    expect(p.sent).toEqual([]);
  });
});
