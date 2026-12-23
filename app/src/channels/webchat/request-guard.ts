/**
 * Which requests may reach the webchat server at all, before any auth runs.
 *
 * Host: a page on another site can re-point its own domain at this server
 * (DNS rebinding) and then talk to it as same-origin. On a localhost or
 * tailnet install that inherits ambient identity, so the Host header must
 * name this server: an IP literal, a loopback name, this machine's name, its
 * Tailscale name, WEBCHAT_PUBLIC_URL's host, or WEBCHAT_ALLOWED_HOSTS
 * (comma-separated; `*` turns the check off). A request through the
 * configured trusted proxy is accepted as it is: its Host is the proxy's own.
 *
 * Origin: a browser WebSocket carries the page's Origin, and a cross-site
 * page must not open one with the visitor's ambient identity. Clients that
 * are not browsers (scripts, CLIs) send none.
 *
 * Actions: a browser request that changes something must come from a page
 * on this origin. Another port or a sibling name on the same site (an app
 * published at :9001, or at app.<tailnet>.ts.net) is a different origin but
 * the same site, so its requests still carry this server's cookie and the
 * visitor's tailnet identity.
 */
import type { IncomingMessage } from 'http';
import net from 'net';
import os from 'os';

import { viaTrustedProxy } from './auth.js';
import { getTailscaleServeState } from './tailscale-serve.js';

const TAILNET_REFRESH_MS = 10 * 60_000;
let tailnet: { names: string[]; at: number } | null = null;
let tailnetLoading: Promise<void> | null = null;

function loadTailnetNames(): Promise<void> {
  tailnetLoading ??= getTailscaleServeState()
    .then((s) => {
      const host = s.url ? new URL(s.url).hostname.toLowerCase() : '';
      tailnet = { names: host ? [host, host.split('.')[0]] : [], at: Date.now() };
    })
    .catch(() => {
      tailnet = { names: [], at: Date.now() };
    })
    .finally(() => {
      tailnetLoading = null;
    });
  return tailnetLoading;
}

const listed = (v: string | undefined): string[] =>
  (v ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);

function hostnameOf(hostHeader: string): string {
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

/** The Host header's name is one of this server's. */
export async function hostAllowed(req: IncomingMessage, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const extra = listed(env.WEBCHAT_ALLOWED_HOSTS);
  if (extra.includes('*') || viaTrustedProxy(req)) return true;
  const host = hostnameOf(String(req.headers.host ?? ''));
  if (!host) return false;
  if (net.isIP(host)) return true; // rebinding needs a name the attacker controls
  const machine = os.hostname().toLowerCase();
  const fixed = ['localhost', machine, `${machine}.local`, ...extra];
  const pub = (env.WEBCHAT_PUBLIC_URL || '').trim();
  if (pub) {
    try {
      fixed.push(new URL(pub).hostname.toLowerCase());
    } catch {
      /* malformed; ignored */
    }
  }
  if (fixed.includes(host) || host.endsWith('.localhost')) return true;
  if (!tailnet || Date.now() - tailnet.at > TAILNET_REFRESH_MS) await loadTailnetNames();
  return tailnet?.names.includes(host) ?? false;
}

/** This machine's Tailscale Serve names (full and short), refreshed every ten minutes. */
export async function tailnetHostNames(): Promise<string[]> {
  if (!tailnet || Date.now() - tailnet.at > TAILNET_REFRESH_MS) await loadTailnetNames();
  return tailnet?.names ?? [];
}

/** No Origin (not a browser), or one whose host is the host the request was sent to. */
export function originAllowed(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  let originHost: string;
  try {
    originHost = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }
  const forwarded = String(req.headers['x-forwarded-host'] ?? '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return originHost === String(req.headers.host ?? '').toLowerCase() || (!!forwarded && originHost === forwarded);
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * A request that may change something: from a page on this origin, or from
 * something that is not a browser (no Sec-Fetch-Site, no Origin). Refuses a
 * same-site or cross-site page, and an opaque (`null`) Origin.
 */
export function actionAllowed(req: IncomingMessage): boolean {
  if (SAFE_METHODS.has((req.method ?? 'GET').toUpperCase())) return true;
  const site = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') return false;
  return originAllowed(req);
}

export function __resetRequestGuardForTest(): void {
  tailnet = null;
  tailnetLoading = null;
}

/**
 * Any request to NanoClaw's API (reads too): not from an opaque page
 * (`Origin: null`: a published app under /apps/, any sandboxed frame), and
 * not a script on another site. A page load from elsewhere (a link to an
 * /api/ file opened from mail) is a navigation and still allowed: its answer
 * goes to the person, not to a script.
 */
export function apiReadAllowed(req: IncomingMessage): boolean {
  if (req.headers.origin === 'null') return false;
  const site = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
  const mode = String(req.headers['sec-fetch-mode'] ?? '').toLowerCase();
  return !(site === 'cross-site' && mode !== 'navigate');
}

/**
 * The raw request path is not in its one canonical spelling. Proxies and the
 * sign-in front door match paths as raw text, while URL parsing here resolves
 * `..`, `%2e` and `\`: `/apps/../api/…` would pass the front door's /apps/
 * exclusion yet land on /api/. Every such spelling is refused before routing,
 * as is any case other than lowercase for the app prefixes the front door
 * may match without regard to case.
 */
export function nonCanonicalPath(rawUrl: string): boolean {
  const q = rawUrl.indexOf('?');
  const p = q < 0 ? rawUrl : rawUrl.slice(0, q);
  if (!p.startsWith('/') || p.includes('//') || p.includes('\\')) return true;
  if (/%(2e|2f|5c|00)/i.test(p) || /[\x00-\x20\x7f#]/.test(p)) return true;
  // An encoded unreserved character (letters, digits, - . _ ~) has a plain
  // spelling; some parsers decode it and some do not (`/%61pps/` is `/apps/`).
  if (/%(3[0-9]|4[1-9a-f]|5[0-9a]|6[1-9a-f]|7[0-9a]|2d|5f|7e)/i.test(p)) return true;
  // `.`, `..` and any segment ending in a dot (`/apps./`, Windows-style trims).
  if (p.split('/').some((s) => s.endsWith('.'))) return true;
  const lower = p.toLowerCase();
  for (const prefix of ['/apps', '/ws/apps', '/app-open']) {
    if ((lower === prefix || lower.startsWith(`${prefix}/`)) && !p.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * A request path as it may go into a log: a published app's capability token
 * (`/apps/<name>/~<token>/…`, also under /ws/) replaced by `~…`. The token is
 * the only credential there, so a log line must never carry it.
 */
export function redactAppToken(path: string): string {
  return path.replace(/(\/apps\/[^/]{1,63}\/)~[^/?#]{1,2048}/gi, '$1~…');
}
