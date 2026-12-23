/**
 * Edge-cookies mode (paths.ts appPathsEdgeCookies): a browser fetches fonts
 * in CORS mode without credentials, always, so behind the front door's
 * sign-in an app's own fonts never arrive. NanoClaw puts them in the app's
 * style sheets as data: URIs instead, fetched from the app's own upstream.
 *
 * The scanner is a single pass over the text with indexOf and a character
 * walk per @font-face block (quotes and parentheses tracked): linear, with no
 * regular expression run over the app's CSS.
 */

import http from 'http';

/** One @font-face src entry, resolved to the app path it names. */
export interface FontRef {
  path: string;
  ext: FontExt;
}
export type FontExt = 'woff2' | 'woff' | 'ttf' | 'otf' | 'eot';
const PREFER: FontExt[] = ['woff2', 'woff', 'ttf', 'otf', 'eot'];
const FORMAT: Record<FontExt, string> = {
  woff2: 'woff2',
  woff: 'woff',
  ttf: 'truetype',
  otf: 'opentype',
  eot: 'embedded-opentype',
};
const MIME: Record<FontExt, string> = {
  woff2: 'font/woff2',
  woff: 'font/woff',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
};

/** Font content types an upstream may answer with. */
export function fontContentType(type: string): boolean {
  const t = type.split(';')[0].trim().toLowerCase();
  return (
    t.startsWith('font/') ||
    t.startsWith('application/font-') ||
    t.startsWith('application/x-font-') ||
    t === 'application/vnd.ms-fontobject' ||
    t === 'application/octet-stream'
  );
}

export function fontExt(path: string): FontExt | null {
  const p = path.split(/[?#]/, 1)[0].toLowerCase();
  const dot = p.lastIndexOf('.');
  const ext = dot < 0 ? '' : p.slice(dot + 1);
  return (PREFER as string[]).includes(ext) ? (ext as FontExt) : null;
}

/** Split at depth-0 `sep`, outside quotes and parentheses. Linear. */
export function splitTop(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === sep && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

/** The URL in `url(…)` at the start of an entry, or null. */
function urlOf(entry: string): string | null {
  const e = entry.trim();
  if (e.slice(0, 4).toLowerCase() !== 'url(') return null;
  const close = e.indexOf(')');
  if (close < 0) return null;
  let u = e.slice(4, close).trim();
  if ((u.startsWith('"') && u.endsWith('"')) || (u.startsWith("'") && u.endsWith("'"))) u = u.slice(1, -1);
  return u;
}

export interface EmbedLimits {
  /** One font, in bytes. */
  perFont: number;
  /** All data: URIs put in one style sheet, in characters. */
  perSheet: number;
  /** No new fetch after this time (ms since epoch): the rest stay URLs. */
  stopAt?: number;
}

/**
 * Put same-app fonts into `css` as data: URIs. `resolve` maps a url() to the
 * app path it names (null: not the app's own); `fetchFont` gets it from the
 * app's upstream (null: unusable). Per @font-face, only the first usable
 * format (woff2 first) is kept; one that cannot be embedded leaves the block
 * as it was. Returns the text and the characters embedded.
 */
export async function embedFonts(
  css: string,
  resolve: (url: string) => string | null,
  fetchFont: (path: string, ext: FontExt) => Promise<Buffer | null>,
  limits: EmbedLimits,
): Promise<{ css: string; embedded: number }> {
  const lower = css.toLowerCase();
  const parts: string[] = [];
  let at = 0;
  let embedded = 0;
  for (;;) {
    const face = lower.indexOf('@font-face', at);
    if (face < 0) break;
    const open = css.indexOf('{', face);
    const close = open < 0 ? -1 : css.indexOf('}', open);
    if (close < 0) break;
    const body = css.slice(open + 1, close);
    const decls = splitTop(body, ';');
    // The last src: is the one a browser uses (an old IE pattern puts an .eot first).
    const isSrc = (d: string): boolean => d.trimStart().slice(0, 4).toLowerCase() === 'src:';
    let srcIdx = -1;
    decls.forEach((d, i) => {
      if (isSrc(d)) srcIdx = i;
    });
    let replaced: string | null = null;
    if (srcIdx >= 0) {
      const d = decls[srcIdx];
      const value = d.slice(d.indexOf(':') + 1);
      const entries = splitTop(value, ',');
      const fonts: Array<FontRef & { i: number }> = [];
      entries.forEach((e, i) => {
        const u = urlOf(e);
        if (u === null || u.startsWith('data:')) return;
        const path = resolve(u);
        const ext = path ? fontExt(path) : null;
        if (path && ext) fonts.push({ path, ext, i });
      });
      fonts.sort((a, b) => PREFER.indexOf(a.ext) - PREFER.indexOf(b.ext));
      for (const f of fonts) {
        if (limits.stopAt !== undefined && Date.now() > limits.stopAt) break;
        const data = await fetchFont(f.path, f.ext).catch(() => null);
        if (!data || data.length > limits.perFont) continue;
        const uri = `url(data:${MIME[f.ext]};base64,${data.toString('base64')}) format("${FORMAT[f.ext]}")`;
        if (embedded + uri.length > limits.perSheet) break;
        embedded += uri.length;
        // local() entries stay first; the other url() entries go.
        const kept = entries.filter((e) => urlOf(e) === null).map((e) => e.trim());
        decls[srcIdx] = `${d.slice(0, d.indexOf(':') + 1)}${[...kept, uri].join(',')}`;
        replaced = decls.filter((x, i) => i === srcIdx || !isSrc(x)).join(';');
        break;
      }
    }
    parts.push(css.slice(at, open + 1), replaced ?? body, '}');
    at = close + 1;
  }
  parts.push(css.slice(at));
  return { css: parts.join(''), embedded };
}

// ── Fetching a font from the app's own upstream ────────────────────────────

export const FONT_MAX_BYTES = 1024 * 1024;
/** data: URI characters per style sheet (base64: about 3 MB of fonts). */
export const FONT_SHEET_MAX_CHARS = 4 * 1024 * 1024;
export const FONT_TIMEOUT_MS = 5_000;
/** Fonts fetched at once, across everyone. */
export const FONT_FETCHES = 4;
/** Bytes of fonts kept between style sheets. */
export const FONT_CACHE_BYTES = 16 * 1024 * 1024;

/** Kept fonts, by route and path, with the validator the app gave them. Reused only after the app answers 304 to that validator for this person. */
const cache = new Map<string, { etag: string | null; modified: string | null; data: Buffer }>();
let cachedBytes = 0;
function remember(key: string, entry: { etag: string | null; modified: string | null; data: Buffer }): void {
  forget(key);
  if (!entry.etag && !entry.modified) return;
  cache.set(key, entry);
  cachedBytes += entry.data.length;
  for (const [k, v] of cache) {
    if (cachedBytes <= FONT_CACHE_BYTES) break;
    cache.delete(k);
    cachedBytes -= v.data.length;
  }
}
function forget(key: string): void {
  const old = cache.get(key);
  if (old) (cache.delete(key), (cachedBytes -= old.data.length));
}

let fetching = 0;
const queue: Array<() => void> = [];
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (fetching >= FONT_FETCHES) await new Promise<void>((r) => queue.push(r));
  fetching++;
  try {
    return await fn();
  } finally {
    fetching--;
    queue.shift()?.();
  }
}

export interface FontUpstream {
  routeId: string;
  host: string;
  port: number;
  tunnel?: (() => unknown) | null;
  /** The request headers for this app path (allowlisted, identity, this person's jar cookies). */
  headers: (path: string) => Record<string, string>;
}

/**
 * GET one font from the app's own upstream: no redirect is followed, only a
 * 200 (or 304 to a kept copy) with a font content type and no content
 * encoding counts, at most FONT_MAX_BYTES, within FONT_TIMEOUT_MS.
 */
export function fetchAppFont(up: FontUpstream, path: string): Promise<Buffer | null> {
  const key = `${up.routeId}\n${path}`;
  return slot(
    () =>
      new Promise<Buffer | null>((resolve) => {
        const kept = cache.get(key);
        const headers: Record<string, string> = { ...up.headers(path), accept: '*/*', 'accept-encoding': 'identity' };
        for (const h of ['if-none-match', 'if-modified-since', 'range', 'if-range']) delete headers[h];
        // This request has no body, whatever the one it is made for had.
        for (const h of Object.keys(headers)) if (h.startsWith('content-')) delete headers[h];
        if (kept?.etag) headers['if-none-match'] = kept.etag;
        else if (kept?.modified) headers['if-modified-since'] = kept.modified;
        let done = false;
        const end = (v: Buffer | null): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(v);
        };
        const r = http.request(
          {
            host: up.host,
            port: up.port,
            method: 'GET',
            path,
            headers,
            ...(up.tunnel ? { createConnection: () => up.tunnel!() as never } : { agent: false }),
          },
          (res) => {
            if (res.statusCode === 304 && kept) return (res.resume(), end(kept.data));
            const type = String(res.headers['content-type'] ?? '');
            if (
              res.statusCode !== 200 ||
              res.headers['content-encoding'] ||
              !fontContentType(type) ||
              Number(res.headers['content-length'] ?? 0) > FONT_MAX_BYTES
            )
              return (res.destroy(), end(null));
            const chunks: Buffer[] = [];
            let size = 0;
            res.on('data', (c: Buffer) => {
              size += c.length;
              if (size > FONT_MAX_BYTES) return (res.destroy(), end(null));
              chunks.push(c);
            });
            res.on('end', () => {
              if (done) return;
              const data = Buffer.concat(chunks);
              const etag = typeof res.headers.etag === 'string' ? res.headers.etag : null;
              const modified = typeof res.headers['last-modified'] === 'string' ? res.headers['last-modified'] : null;
              remember(key, { etag, modified, data });
              end(data);
            });
            res.on('error', () => end(null));
          },
        );
        const timer = setTimeout(() => (r.destroy(), end(null)), FONT_TIMEOUT_MS);
        timer.unref?.();
        r.on('error', () => end(null));
        r.end();
      }),
  );
}

/**
 * The app path a url() in a style sheet at `sheetPath` names, or null when it
 * is not the app's own (another host, a scheme, protocol-relative, /apps/ or
 * /ws). `appHost` URLs count as the app's.
 */
export function appPathOf(ref: string, sheetPath: string, appHost: string): string | null {
  const t = ref.trim();
  if (!t || t.length > 2048 || t.startsWith('//') || /[\s\\]/.test(t)) return null;
  let abs = t;
  for (const own of [`http://${appHost}`, `https://${appHost}`]) {
    if (t === own || t.startsWith(`${own}/`)) abs = t.slice(own.length) || '/';
  }
  if (abs === t && /^[a-z][a-z0-9+.-]{0,31}:/i.test(t)) return null;
  let u: URL;
  try {
    u = new URL(abs, `http://app.invalid${sheetPath.startsWith('/') ? sheetPath : `/${sheetPath}`}`);
  } catch {
    return null;
  }
  if (u.host !== 'app.invalid') return null;
  if (/^\/(apps\/|ws(\/|$))/.test(u.pathname)) return null;
  return `${u.pathname}${u.search}`;
}

export function __resetFontsForTest(): void {
  cache.clear();
  cachedBytes = 0;
}
