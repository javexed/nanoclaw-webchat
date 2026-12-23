/**
 * Fonts put into an app's style sheets as data: URIs (edge-cookies mode):
 * only the app's own, only fonts, within the caps, in linear time.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  FONT_MAX_BYTES,
  __resetFontsForTest,
  appPathOf,
  embedFonts,
  fetchAppFont,
  fontExt,
  splitTop,
  type FontUpstream,
} from './font-embed.js';

const WOFF2 = Buffer.from('wOF2-font-bytes');
let server: http.Server;
let port = 0;
const hits: Array<{ url: string; headers: http.IncomingHttpHeaders }> = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits.push({ url: req.url ?? '', headers: req.headers });
    const u = req.url ?? '';
    if (u.startsWith('/assets/icons.woff2')) {
      if (req.headers['if-none-match'] === '"v1"') return void res.writeHead(304).end();
      return void res.writeHead(200, { 'Content-Type': 'font/woff2', ETag: '"v1"' }).end(WOFF2);
    }
    if (u === '/assets/icons.woff') return void res.writeHead(200, { 'Content-Type': 'font/woff' }).end('woff');
    if (u === '/assets/big.woff2')
      return void res.writeHead(200, { 'Content-Type': 'font/woff2' }).end(Buffer.alloc(FONT_MAX_BYTES + 1));
    if (u === '/assets/page.woff2') return void res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>');
    if (u === '/assets/moved.woff2') return void res.writeHead(302, { Location: 'https://evil.example/x.woff2' }).end();
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  hits.length = 0;
  __resetFontsForTest();
});

const up = (): FontUpstream => ({
  routeId: 'r1',
  host: '127.0.0.1',
  port,
  headers: () => ({ host: 'notes.apps.example.com', cookie: 'sid=1', 'if-none-match': 'stale', range: 'bytes=0-1' }),
});
const limits = { perFont: FONT_MAX_BYTES, perSheet: 4 * 1024 * 1024 };
const run = (css: string, sheet = '/assets/index-1.css') =>
  embedFonts(
    css,
    (ref) => appPathOf(ref, sheet, 'notes.apps.example.com'),
    (p) => fetchAppFont(up(), p),
    limits,
  );

describe('font embedding', () => {
  it('keeps the woff2 only, as a data: URI, and local() entries', async () => {
    const css =
      '.a{color:red}@font-face{font-family:primeicons;font-display:block;' +
      'src:url(./icons.eot?#iefix) format("embedded-opentype"),local("Prime"),url("./icons.woff2?x=1") format("woff2"),url(icons.woff) format("woff");' +
      'font-weight:400}.b{}';
    const out = await run(css);
    expect(out.css).toContain(`url(data:font/woff2;base64,${WOFF2.toString('base64')}) format("woff2")`);
    expect(out.css).toContain('local("Prime")');
    expect(out.css).not.toMatch(/icons\.(eot|woff2\?|woff\))/);
    expect(out.css.startsWith('.a{color:red}@font-face{')).toBe(true);
    expect(out.css.endsWith(';font-weight:400}.b{}')).toBe(true);
    expect(out.embedded).toBeGreaterThan(0);
    // Asked as this person, uncompressed, never conditional or ranged on their behalf.
    expect(hits).toHaveLength(1);
    expect(hits[0].headers.cookie).toBe('sid=1');
    expect(hits[0].headers['accept-encoding']).toBe('identity');
    expect(hits[0].headers.range).toBeUndefined();
    expect(hits[0].headers['if-none-match']).toBeUndefined();
  });

  it('uses the last src: (the one browsers use) and drops the earlier ones', async () => {
    const out = await run(
      '@font-face{font-family:p;src:url(./icons.eot);src:url(./icons.eot?#iefix) format("embedded-opentype"),url(./icons.woff2) format("woff2"),url(./icons.svg?#p) format("svg");font-display:block}',
    );
    expect(out.css).toBe(
      `@font-face{font-family:p;src:url(data:font/woff2;base64,${WOFF2.toString('base64')}) format("woff2");font-display:block}`,
    );
  });

  it('reuses a kept font only after the app confirms it (304)', async () => {
    const css = '@font-face{src:url(/assets/icons.woff2)}';
    const first = await run(css);
    const second = await run(css);
    expect(second.css).toBe(first.css);
    expect(hits[1].headers['if-none-match']).toBe('"v1"');
  });

  it('falls back to the next format when the first is too large or not a font', async () => {
    const out = await run('@font-face{src:url(big.woff2),url(page.woff2),url(icons.woff)}');
    expect(out.css).toBe(
      `@font-face{src:url(data:font/woff;base64,${Buffer.from('woff').toString('base64')}) format("woff")}`,
    );
  });

  it('leaves the block alone when nothing usable is there', async () => {
    for (const css of [
      '@font-face{src:url(big.woff2)}',
      '@font-face{src:url(page.woff2)}',
      '@font-face{src:url(moved.woff2)}', // a redirect is not followed
      '@font-face{src:url(missing.woff2)}',
      '@font-face{src:url(icons.png)}',
    ])
      expect((await run(css)).css).toBe(css);
    expect(hits.every((h) => !h.url.includes('evil'))).toBe(true);
  });

  it('never fetches anything but the app', async () => {
    const css =
      '@font-face{src:url(https://evil.example/assets/icons.woff2),url(//evil.example/assets/icons.woff2),' +
      'url(data:font/woff2;base64,AAAA),url(/apps/other/~t/icons.woff2),url(/ws/icons.woff2),url(javascript:x.woff2)}';
    expect((await run(css)).css).toBe(css);
    expect(hits).toHaveLength(0);
    expect(appPathOf('https://notes.apps.example.com/assets/a.woff2', '/x.css', 'notes.apps.example.com')).toBe(
      '/assets/a.woff2',
    );
    expect(appPathOf('../../../../a.woff2', '/x/y.css', 'h')).toBe('/a.woff2');
    expect(appPathOf('a\\b.woff2', '/x.css', 'h')).toBeNull();
  });

  it('stops at the per-sheet cap, leaving the rest as URLs', async () => {
    const css = '@font-face{src:url(icons.woff2)}@font-face{src:url(icons.woff)}';
    const out = await embedFonts(
      css,
      (ref) => appPathOf(ref, '/assets/a.css', 'h'),
      (p) => fetchAppFont(up(), p),
      { perFont: FONT_MAX_BYTES, perSheet: 80 },
    );
    expect(out.css).toContain('data:font/woff2');
    expect(out.css).toContain('url(icons.woff)');
    expect(out.embedded).toBeLessThanOrEqual(80);
  });

  it('reads hostile CSS in linear time', async () => {
    const n = 200_000;
    const cases = [
      '@font-face{'.repeat(n),
      `@font-face{src:${'url('.repeat(n)}`,
      `@font-face{src:${'('.repeat(n)}}`,
      `@font-face{src:"${'\\'.repeat(n)}}`,
      `@font-face{src:${"url('a.woff2'".repeat(n / 10)}}`,
    ];
    for (const css of cases) {
      const t = Date.now();
      await embedFonts(
        css,
        () => null,
        async () => null,
        limits,
      );
      expect(Date.now() - t).toBeLessThan(1500);
    }
    const t = Date.now();
    splitTop(`${'"a",'.repeat(n)}${"'".repeat(n)}`, ',');
    expect(Date.now() - t).toBeLessThan(500);
  });

  it('knows font files by extension', () => {
    expect(fontExt('/a/b.WOFF2?v=1#x')).toBe('woff2');
    expect(fontExt('/a/b.svg')).toBeNull();
    expect(fontExt('/a/b')).toBeNull();
  });
});
