/**
 * Published apps on NanoClaw's own address: /apps/<name>/… forwards to the
 * app published under that name, for installs whose only way in is
 * NanoClaw's own host. Off unless WEBCHAT_APP_PATHS=1.
 *
 * The app's code is the agent's and it shares NanoClaw's host, so:
 *
 * - Every response under /apps/ carries `Content-Security-Policy: sandbox …`
 *   without allow-same-origin or allow-top-navigation: the app always runs in
 *   an opaque origin (framed or opened on its own) and cannot read NanoClaw's
 *   cookies, storage or API answers.
 * - Nothing under /apps/ trusts NanoClaw's sign-in (cookies, the sign-in
 *   proxy's headers, bearer tokens): the sign-in proxy is set to leave
 *   /apps/* alone, and those headers are never read or forwarded. The address
 *   carries a capability token instead, /apps/<name>/~<token>/… (app-token.ts),
 *   checked on every request and WebSocket upgrade. A person gets one from
 *   /app-open/<name>/…, a normal NanoClaw page behind the normal sign-in, which
 *   frames the token address under NanoClaw's bar (app-bar.ts): the token is
 *   never in the address bar or the history. A page of the app loaded on its
 *   own goes back there. There is no exception: nothing under /apps/ is
 *   served without a token, and no app ever runs unsandboxed on NanoClaw's
 *   own origin.
 * - Requests to the app are built from an allow list of headers; NanoClaw sets
 *   the X-Forwarded-* and identity headers itself.
 * - The app's cookies stay on NanoClaw's side (cookie-jar.ts).
 * - Its redirects stay inside its own prefix, or leave NanoClaw's host
 *   entirely by a "Leaving to <host>" page (no redirect of its own); one that
 *   points elsewhere on NanoClaw's host is refused.
 * - NanoClaw's own API refuses an opaque or cross-site page (server.ts).
 */
import http, { type IncomingMessage, type ServerResponse } from 'http';
import net from 'net';
import os from 'os';
import type { Duplex } from 'stream';

import { audit } from '../../../audit.js';
import { log } from '../../../log.js';
import { canAccessRoomRef } from '../access.js';
import { authenticateRequest, oidcLoginEnabled, viaTrustedProxy } from '../auth.js';
import { LOGIN_PATH } from '../oidc-login.js';
import { isGlobalAdmin, isOwner } from '../roles.js';
import { workloadDown, workloadJustStarted, workloadTunnel, workloadWaking } from '../workload-tunnel.js';
import { getUser } from '../../../modules/permissions/db/users.js';
import { mintAppToken, stillLive, TOKEN_MAX_MS, verifyAppToken, type AppTokenClaims } from './app-token.js';
import { appPage, appPageCsp, frameKind } from './app-bar.js';
import { authorize, type Caller } from './authorize.js';
import { cookieHeader, storeCookies } from './cookie-jar.js';
import { FONT_MAX_BYTES, FONT_SHEET_MAX_CHARS, appPathOf, embedFonts, fetchAppFont } from './font-embed.js';
import { identityHeaders } from '../../../modules/workloads/gateway/internal.js';
import { jwks } from '../../../modules/workloads/gateway/keys.js';
import { noteOpened } from '../../../modules/workloads/opened.js';
import { appRelayOn, AT_SHIM_JS, RELAY_SHIM_JS } from './relay.js';
import { isLive, listRoutes, type GatewayRoute } from './store.js';

export const APP_PATH_PREFIX = '/apps/';
/** The signed-in way in: mints a token and sends the person to /apps/<name>/~<token>/… */
export const APP_ENTRY_PREFIX = '/app-open/';

const NAME = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const PATH_RE = new RegExp(`^/apps/(${NAME})(/.*)?$`);
const ENTRY_RE = new RegExp(`^/app-open/(${NAME})(/.*)?$`);
const SOCKET_RE = new RegExp(`^(?:/ws)?/apps/(${NAME})(/.*)$`);
const TOKEN_RE = /^\/~([A-Za-z0-9_-]{40,1400})(\/.*)?$/;

/** Never allow-same-origin, never allow-top-navigation. Framed by NanoClaw's own page (app-bar.ts), no other. */
export const SANDBOX_CSP =
  "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals; frame-ancestors 'self'";

/**
 * WEBCHAT_APP_PATHS_EDGE_COOKIES=1: the front door's sign-in (App Service
 * EasyAuth) stays on in front of /apps/, and the app's pages must send its
 * cookie for their own requests to get through it. Off by default.
 *
 * - The sandbox adds `allow-same-site-none-cookies` (Chrome/Edge 135+):
 *   requests from the page, which is top level and so first-party, carry
 *   SameSite=None cookies (EasyAuth's AppServiceAuthSession). It grants no
 *   script access to any cookie (the page's origin stays opaque:
 *   document.cookie still throws), no Lax or Strict cookie (NanoClaw's own
 *   session cookie is SameSite=Lax), no storage, and nothing of NanoClaw's
 *   origin. NanoClaw still reads no cookie under /apps/ (the token is the
 *   only credential) and passes none to the app.
 * - Pages are rewritten so the browser asks with credentials (crossorigin=
 *   "use-credentials"; the shim's fetch, XHR and EventSource), and answers
 *   allow credentials for Origin: null as before.
 * - Referrer-Policy is strict-origin: a POST carries `https://<host>/`
 *   (EasyAuth refuses a write without a Referer), never the token path.
 */
export const appPathsEdgeCookies = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.WEBCHAT_APP_PATHS_EDGE_COOKIES === '1';
export const sandboxCsp = (): string => {
  return appPathsEdgeCookies()
    ? SANDBOX_CSP.replace('allow-modals;', 'allow-modals allow-same-site-none-cookies;')
    : SANDBOX_CSP;
};
/** The same sandbox as an iframe's attribute. */
const sandboxTokens = (): string =>
  sandboxCsp()
    .split(';')[0]
    .replace(/^sandbox /, '');
const UPSTREAM_TIMEOUT_MS = 120_000;
/** Pages and style sheets are rewritten in memory; one larger than this is refused (502), never passed on unrewritten. */
export const MAX_REWRITE_BYTES = 1024 * 1024;
/** A rewritten page may grow to this much (links gain the /apps/<name>/~<token> prefix); larger: 502. */
export const MAX_REWRITTEN_BYTES = 2 * MAX_REWRITE_BYTES;
/**
 * Pages being buffered for rewriting at once: in all, per app (so one slow
 * app can't hold them all), and per person and app. More wait, then 503.
 */
export const MAX_REWRITES = 6;
export const MAX_REWRITES_PER_ROUTE = 4;
export const MAX_REWRITES_PER_CALLER = 2;
/** Requests one person has open to one app at once (each holds an upstream connection); more wait, then 503. */
export const MAX_UPSTREAM_PER_CALLER = 16;
/** WebSockets one person has open to one app at once; more are refused (503). */
export const MAX_SOCKETS_PER_CALLER = 8;
const SLOT_QUEUE_MAX = 64;
/** The whole of a buffered page must arrive within this. */
export const REWRITE_DEADLINE_MS = 15_000;
/** The app must answer a WebSocket handshake within this. */
export const SOCKET_HANDSHAKE_MS = 30_000;
const timing = { rewriteWaitMs: 5_000, rewriteDeadlineMs: REWRITE_DEADLINE_MS, handshakeMs: SOCKET_HANDSHAKE_MS };
export function __setTimingForTest(t: Partial<typeof timing> = {}): void {
  Object.assign(
    timing,
    { rewriteWaitMs: 5_000, rewriteDeadlineMs: REWRITE_DEADLINE_MS, handshakeMs: SOCKET_HANDSHAKE_MS },
    t,
  );
}

/** Thrown inside rootPaths when the rewritten text passes its limit. */
export class RewriteTooLarge extends Error {}

/**
 * Counted slots, in all, per route and per caller (a person and a route). A
 * caller waits (their upstream response or request stays unsent or unread,
 * so nothing is buffered) up to 5 s for one; a full queue or a long wait is
 * null. take returns the release (once), or null.
 */
class Slots {
  private now = 0;
  private readonly byRoute = new Map<string, number>();
  private readonly byCaller = new Map<string, number>();
  private readonly waiters: Array<{ caller: string; route: string; go: () => void }> = [];
  constructor(private readonly caps: { total: number; route: number; caller: number }) {}

  private tryTake(caller: string, route: string): boolean {
    if (
      this.now >= this.caps.total ||
      (this.byRoute.get(route) ?? 0) >= this.caps.route ||
      (this.byCaller.get(caller) ?? 0) >= this.caps.caller
    )
      return false;
    this.now++;
    this.byRoute.set(route, (this.byRoute.get(route) ?? 0) + 1);
    this.byCaller.set(caller, (this.byCaller.get(caller) ?? 0) + 1);
    return true;
  }

  private release(caller: string, route: string): void {
    this.now--;
    for (const [m, k] of [
      [this.byRoute, route],
      [this.byCaller, caller],
    ] as const) {
      const n = (m.get(k) ?? 1) - 1;
      if (n > 0) m.set(k, n);
      else m.delete(k);
    }
    for (let i = 0; i < this.waiters.length; i++) {
      if (this.tryTake(this.waiters[i].caller, this.waiters[i].route)) {
        const [w] = this.waiters.splice(i, 1);
        w.go();
        return;
      }
    }
  }

  /** At once or not at all. */
  takeNow(caller: string, route: string): (() => void) | null {
    return this.tryTake(caller, route) ? this.freer(caller, route) : null;
  }

  async take(caller: string, route: string): Promise<(() => void) | null> {
    if (this.tryTake(caller, route)) return this.freer(caller, route);
    if (this.waiters.length >= SLOT_QUEUE_MAX) return null;
    return new Promise((resolve) => {
      const w = {
        caller,
        route,
        go: () => {
          clearTimeout(timer);
          resolve(this.freer(caller, route));
        },
      };
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(w);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve(null);
      }, timing.rewriteWaitMs);
      timer.unref?.();
      this.waiters.push(w);
    });
  }

  private freer(caller: string, route: string): () => void {
    let once = false;
    return () => {
      if (!once) {
        once = true;
        this.release(caller, route);
      }
    };
  }

  state(): { now: number; waiting: number } {
    return { now: this.now, waiting: this.waiters.length };
  }
}

const rewriteSlots = new Slots({ total: MAX_REWRITES, route: MAX_REWRITES_PER_ROUTE, caller: MAX_REWRITES_PER_CALLER });
const upstreamSlots = new Slots({ total: Infinity, route: Infinity, caller: MAX_UPSTREAM_PER_CALLER });
const socketSlots = new Slots({ total: Infinity, route: Infinity, caller: MAX_SOCKETS_PER_CALLER });

/** `key`: the person and the app; `route`: the app (default: the key's own). */
export const takeRewriteSlot = (key: string, route = key): Promise<(() => void) | null> =>
  rewriteSlots.take(key, route);
export const takeUpstreamSlot = (key: string): Promise<(() => void) | null> => upstreamSlots.take(key, key);
export function __rewriteSlotsForTest(): { now: number; waiting: number } {
  return rewriteSlots.state();
}
export function __upstreamSlotsForTest(): { requests: number; sockets: number } {
  return { requests: upstreamSlots.state().now, sockets: socketSlots.state().now };
}

/** How often an open app WebSocket checks that its token still holds (sign-outs). */
export const SOCKET_RECHECK_MS = 2 * 60_000;
let socketRecheckMs = SOCKET_RECHECK_MS;
export function __setSocketRecheckForTest(ms: number = SOCKET_RECHECK_MS): void {
  socketRecheckMs = ms;
}

export const appPathsEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.WEBCHAT_APP_PATHS === '1';

/** Shown while a sleeping stack starts; reloads every 3 s. */
/** How long the starting page keeps reloading before it says the app is not answering. */
export const STARTING_PAGE_MS = 2 * 60_000;
/** The starting page's own query parameter (when it first showed); never passed to the app. */
const START_PARAM_RE = /(^|&)nc-start=\d{1,16}(?=&|$)/;
const pageText = (text: string): string =>
  `<p style="font:16px system-ui,sans-serif;margin:3em auto;max-width:24em;text-align:center">${text}</p>`;

const escHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A sleeping app whose wake failed, and why (no room, too slow, or it would not start); a reload link, no auto-reload. */
export function downPage(path: string, reason: string | null): string {
  const why = reason ?? 'This app could not start.';
  return `<!doctype html><meta charset="utf-8"><title>Could not start</title>${pageText(
    `${escHtml(why)} Try again in a few minutes. <a href="${escHtml(path)}">Reload</a>`,
  )}`;
}

/** The query without the starting page's own parameter ('' or '?…'). Pure. */
export function stripStartParam(query: string): string {
  if (!query.includes('nc-start=')) return query;
  const q = query.slice(1).replace(START_PARAM_RE, '').replace(/^&/, '');
  return q ? `?${q}` : '';
}

/**
 * The page a sleeping (or just woken) app's page load gets: "Starting…",
 * reloading itself every 3 s (no script: the sandbox page runs none of ours)
 * for STARTING_PAGE_MS, then "Not answering." with a reload link.
 */
export function startingPage(path: string, query: string, now = Date.now(), note = 'Starting…'): string {
  const first = Number(START_PARAM_RE.exec(query.slice(1))?.[0].replace(/^&?nc-start=/, '') ?? NaN);
  const since = Number.isFinite(first) && first <= now && now - first < 24 * 3600_000 ? first : now;
  const clean = stripStartParam(query);
  const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  if (now - since > STARTING_PAGE_MS)
    return `<!doctype html><meta charset="utf-8"><title>Not answering</title>${pageText(
      `${note.includes('waiting for the app') ? 'Started, but the app is not answering.' : 'Still not answering.'} <a href="${esc(path + clean)}">Reload</a>`,
    )}`;
  const next = `${path}${clean ? `${clean}&` : '?'}nc-start=${since}`;
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="3;url=${esc(next)}"><title>Starting</title>${pageText(escHtml(note))}`;
}

/**
 * Where an app's redirect off NanoClaw's host goes instead: a page of ours
 * that names the host, with a link (a new tab: the frame may not leave the
 * app). Never a redirect, a refresh or a script. `url`: as rewriteLocation
 * gave it (absolute http(s)). Pure.
 */
export function leavingPage(url: string): string {
  const esc = (s: string): string =>
    s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const host = new URL(url).host;
  return `<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark"><title>Leaving</title>${pageText(
    `Leaving to <b>${esc(host)}</b><br><a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Open</a>`,
  )}`;
}

/** The route an /apps/<name>/ path names: the one live route whose first label is <name>. */
export function routeForName(name: string, routes: GatewayRoute[]): GatewayRoute | null {
  const live = routes.filter((r) => isLive(r));
  const byLabel = live.filter((r) => r.hostname.split('.')[0] === name);
  return byLabel.length === 1 ? byLabel[0] : null;
}

/**
 * A path that could mean something else once decoded or normalised: encoded
 * slashes, backslashes and dots, dot segments, control characters. Refused
 * outright rather than interpreted. Pure.
 */
export function unsafeAppPath(rawPath: string): boolean {
  if (/%(2f|5c|2e|00)/i.test(rawPath)) return true;
  if (/[\\\x00-\x1f\x7f]/.test(rawPath)) return true;
  return rawPath.split('/').some((seg) => seg === '..' || seg === '.');
}

// ── requests to the app ──────────────────────────────────────────────────────

/** The only browser headers an app receives. Cookies come from the jar; X-Forwarded-* and identity from NanoClaw. */
const ALLOW_REQUEST =
  /^(accept|accept-language|content-type|content-length|content-language|content-encoding|user-agent|range|if-match|if-none-match|if-modified-since|if-unmodified-since|if-range|cache-control|pragma|x-requested-with|authorization|x-csrf-token|x-xsrf-token)$/;
/**
 * Edge-cookies mode: the front door answers a cookie-less CORS preflight
 * itself, so the shim never makes one. A request that would need one goes
 * as a simple request (POST, text/plain) with the real method, content type
 * and app headers in `?__nc=<base64url JSON {m,h}>`; NanoClaw unwraps it
 * here. It carries nothing a preflight would not have been granted (the
 * methods and ALLOW_REQUEST headers the OPTIONS answer below allows), and
 * the app never sees it.
 */
export const ENVELOPE_PARAM = '__nc';
const ENVELOPE_MAX = 8192;
const ENVELOPE_METHODS = /^(GET|HEAD|POST|PUT|PATCH|DELETE)$/;
export type Envelope = { ok: true; method: string; headers: Record<string, string>; query: string } | { ok: false };

/** Read and strip the envelope from a query ('' or '?…'); null when there is none. Pure. */
export function readEnvelope(query: string, reqMethod: string | undefined): Envelope | null {
  if (!query.includes(`${ENVELOPE_PARAM}=`)) return null;
  const parts = query.slice(1).split('&');
  const mine = parts.filter((p) => p.startsWith(`${ENVELOPE_PARAM}=`));
  if (mine.length === 0) return null;
  const bad: Envelope = { ok: false };
  if (mine.length !== 1) return bad;
  const raw = mine[0].slice(ENVELOPE_PARAM.length + 1);
  if (raw.length === 0 || raw.length > ENVELOPE_MAX || !/^[A-Za-z0-9_-]+$/.test(raw)) return bad;
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf-8'));
  } catch {
    return bad;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return bad;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).some((k) => k !== 'm' && k !== 'h')) return bad;
  if (typeof o.m !== 'string' || !ENVELOPE_METHODS.test(o.m)) return bad;
  const sent = String(reqMethod ?? '');
  // It rides on a simple request; a GET or HEAD stays what it is.
  if (!/^(GET|HEAD|POST)$/.test(sent) || ((sent === 'GET' || sent === 'HEAD') && o.m !== sent)) return bad;
  // A HEAD's answer has a length and no body: passed on for a POST, the next answer on the connection would be read as it.
  if (o.m === 'HEAD' && sent !== 'HEAD') return bad;
  const headers: Record<string, string> = {};
  if (o.h !== undefined) {
    if (!o.h || typeof o.h !== 'object' || Array.isArray(o.h)) return bad;
    const h = o.h as Record<string, unknown>;
    if (Object.keys(h).length > 32) return bad;
    for (const [k, val] of Object.entries(h)) {
      if (!ALLOW_REQUEST.test(k) || k === 'content-length' || k === 'content-encoding') return bad;
      if (typeof val !== 'string' || val.length > 4096 || !/^[\x20-\x7e]*$/.test(val)) return bad;
      headers[k] = val;
    }
  }
  const restQuery = parts.filter((p) => !p.startsWith(`${ENVELOPE_PARAM}=`)).join('&');
  return { ok: true, method: o.m, headers, query: restQuery ? `?${restQuery}` : '' };
}

const ALLOW_SOCKET = /^(sec-websocket-key|sec-websocket-version|sec-websocket-protocol|sec-websocket-extensions)$/;

/**
 * Authorization is the app's own (its page sets it): NanoClaw's bearer never
 * reaches /apps/ in a browser. Behind a sign-in proxy (`proxied`) a Basic
 * password is dropped: the browser may be attaching the proxy's own. Pure.
 */
export function allowedRequestHeaders(
  headers: IncomingMessage['headers'],
  opts: { socket?: boolean; proxied?: boolean } = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    const key = k.toLowerCase();
    if (!ALLOW_REQUEST.test(key) && !(opts.socket && ALLOW_SOCKET.test(key))) continue;
    // A handshake has no body: a length would make the app read the socket's bytes as one.
    if (opts.socket && key.startsWith('content-')) continue;
    if (opts.proxied && key === 'authorization' && /^\s*basic(\s|$)/i.test(String(v))) continue;
    out[key] = Array.isArray(v) ? v.join(', ') : v;
  }
  return out;
}

/** The address the person used, as NanoClaw sees it: a trusted proxy's own X-Forwarded-*, else this connection. */
function publicView(req: IncomingMessage): { host: string; proto: 'http' | 'https'; client: string } {
  const first = (v: string | string[] | undefined): string =>
    String(Array.isArray(v) ? v[0] : (v ?? ''))
      .split(',')[0]
      .trim();
  const trusted = viaTrustedProxy(req);
  const host = (trusted && first(req.headers['x-forwarded-host'])) || first(req.headers.host);
  const p = trusted ? first(req.headers['x-forwarded-proto']).toLowerCase() : '';
  const tls = Boolean((req.socket as { encrypted?: boolean }).encrypted);
  const proto = p === 'http' || p === 'https' ? p : tls ? 'https' : 'http';
  const peer = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
  const client = (trusted && first(req.headers['x-forwarded-for'])) || peer;
  return { host: /^[A-Za-z0-9.:[\]-]{1,255}$/.test(host) ? host : 'localhost', proto, client };
}

/** Host names that are NanoClaw's own: a redirect there must stay inside the app's prefix. */
function ownHosts(req: IncomingMessage): string[] {
  const names = new Set<string>(['localhost', os.hostname().toLowerCase()]);
  const add = (v: string | undefined): void => {
    for (const part of String(v ?? '').split(',')) {
      const h = part.trim().toLowerCase();
      if (!h || h === '*') continue;
      try {
        names.add(new URL(`http://${h}`).hostname);
      } catch {
        /* ignored */
      }
    }
  };
  add(req.headers.host);
  add(String(req.headers['x-forwarded-host'] ?? ''));
  add(process.env.WEBCHAT_ALLOWED_HOSTS);
  try {
    if (process.env.WEBCHAT_PUBLIC_URL) names.add(new URL(process.env.WEBCHAT_PUBLIC_URL).hostname.toLowerCase());
  } catch {
    /* ignored */
  }
  return [...names];
}

/** The app's prefix without its token: /apps/<name>. */
const bareOf = (base: string): string => base.replace(/\/~[^/]*$/, '');

/** Strip /apps/<name>[/~<token>] from a path that already carries the app's prefix. */
function underPrefix(pathname: string, name: string): string | null {
  const prefix = `/apps/${name}`;
  if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return null;
  const rest = pathname.slice(prefix.length) || '/';
  const t = TOKEN_RE.exec(rest);
  return t ? (t[2] ?? '/') : rest;
}

export interface LocationContext {
  /** /apps/<name>/~<token> */
  base: string;
  name: string;
  /** The route's own host name (the Host the app was sent). */
  appHost: string;
  /** NanoClaw's own names. */
  ownHosts: string[];
  /** The app-side path of the request the redirect answers. */
  requestPath: string;
}

/**
 * Where an app's redirect may send the browser. Resolved against the request
 * the app answered: inside the app (its own host, or NanoClaw's under its
 * prefix) → the same place under this token; another site → as is; anywhere
 * else on NanoClaw's host, or not http(s) → null (refused). Pure.
 */
export function rewriteLocation(location: string, ctx: LocationContext): string | null {
  if (/[\\\x00-\x1f\x7f]/.test(location)) return null;
  let u: URL;
  try {
    u = new URL(location, `http://${ctx.appHost}${ctx.requestPath.startsWith('/') ? ctx.requestPath : '/'}`);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  const tail = `${u.search}${u.hash}`;
  if (host === ctx.appHost.toLowerCase()) {
    return `${ctx.base}${underPrefix(u.pathname, ctx.name) ?? u.pathname}${tail}`;
  }
  if (ctx.ownHosts.includes(host)) {
    const rest = underPrefix(u.pathname, ctx.name);
    return rest === null ? null : `${ctx.base}${rest}${tail}`;
  }
  return u.toString();
}

/**
 * Same-host absolute paths in HTML and CSS (`/sites/x.css`, `url(/img/a.png)`,
 * `https://<app host>/node/1`) point at the app's root, which under /apps/ is
 * `<base>`: map them there. Other hosts and paths already under /apps/ or /ws
 * are left alone. Pure.
 */
export function rootPaths(
  text: string,
  base: string,
  appHost: string,
  kind: 'html' | 'css',
  maxOut = Number.POSITIVE_INFINITY,
): string {
  // Each rewritten link gains `base`: a page of nothing but links grows many
  // times over. Counted as it goes, and stopped (RewriteTooLarge) at maxOut.
  let grown = 0;
  const grew = (from: string, to: string): void => {
    grown += to.length - from.length;
    if (text.length + grown > maxOut) throw new RewriteTooLarge();
  };
  const owns = [`http://${appHost}`, `https://${appHost}`];
  // The app's own prefix as it was told it (X-Forwarded-Prefix, no token).
  const bare = `${bareOf(base)}/`;
  const map = (v: string): string => {
    const t = v.trim();
    if (t.startsWith('//')) return v;
    if (bare !== `${base}/` && t.startsWith(bare) && !t.startsWith(`${base}/`))
      return `${base}/${t.slice(bare.length)}`;
    if (t.startsWith('/')) return /^\/(apps\/|ws(\/|$|\?))/.test(t) ? v : `${base}${t}`;
    for (const own of owns) {
      if (t === own || t.startsWith(`${own}/`)) return `${base}${t.slice(own.length) || '/'}`;
    }
    return v;
  };
  // Every pattern here runs on the app's own bytes, so each is bounded and
  // stops at the next delimiter: no input makes it go back over what it read
  // (a page of `url(` or `<head` without a close must not freeze the process).
  let out = text.replace(/url\(\s{0,64}(['"]?)([^'"()\s]{1,2048})\1\s{0,64}\)/g, (m, q: string, ref: string) => {
    const mapped = map(ref);
    if (mapped === ref) return m;
    grew(ref, mapped);
    return `url(${q}${mapped}${q})`;
  });
  if (kind === 'css') return out;
  out = out.replace(
    /(\s(?:href|src|action|formaction|poster|data)\s{0,64}=\s{0,64})(?:(["'])([^"'<>]{0,4096})\2|(\/[^\s>"'<]{0,4096}))/gi,
    (m, lead: string, q: string | undefined, quoted: string | undefined, bare: string | undefined) => {
      const ref = q ? (quoted ?? '') : (bare ?? '');
      const mapped = map(ref);
      if (mapped === ref) return m;
      grew(ref, mapped);
      return q ? `${lead}${q}${mapped}${q}` : `${lead}${mapped}`;
    },
  );
  return out.replace(
    /(\s(?:srcset|imagesrcset)\s{0,64}=\s{0,64})(["'])([^"'<>]{0,8192})\2/gi,
    (m, lead: string, q: string, set: string) =>
      `${lead}${q}${set
        .split(',')
        .map((part) =>
          part.replace(/^(\s*)(\S+)/, (_x, sp: string, u: string) => {
            const mapped = map(u);
            if (mapped !== u) grew(u, mapped);
            return `${sp}${mapped}`;
          }),
        )
        .join(',')}${q}`,
  );
}

/**
 * Put in the app's pages, first in <head>. It grants nothing: it runs in the
 * app's opaque origin with the app's own powers. It keeps storage and
 * document.cookie from throwing (in-memory for the page's life), keeps the
 * app's own same-host requests under its prefix, and sends its WebSockets by
 * /ws/apps/… (the edge passes upgrades under /ws only).
 */
export const SHIM_JS = `(function(){var P=__PREFIX__,Q=__BARE__,C=__CRED__;
try{document.cookie}catch(e){try{Object.defineProperty(document,'cookie',{get:function(){return ''},set:function(){},configurable:true})}catch(_){}}
function mem(){var d={};return{getItem:function(k){return Object.prototype.hasOwnProperty.call(d,k)?d[k]:null},setItem:function(k,v){d[k]=String(v)},removeItem:function(k){delete d[k]},clear:function(){d={}},key:function(i){return Object.keys(d)[i]||null},get length(){return Object.keys(d).length}}}
['localStorage','sessionStorage'].forEach(function(n){try{window[n].length}catch(e){try{Object.defineProperty(window,n,{value:mem(),configurable:true})}catch(_){}}});
function fix(x){var p=x.pathname;if(p.indexOf(P)===0)return x;if(Q!==P&&p.indexOf(Q)===0){x.pathname=P+p.slice(Q.length);return x}if(p.indexOf('/apps/')===0||p==='/ws'||p.indexOf('/ws/')===0)return x;x.pathname=P+p.slice(1);return x}
function mapped(u){try{var x=new URL(String(u),location.href);if(x.host!==location.host||!/^https?:$/.test(x.protocol))return u;return fix(x).toString()}catch(e){return u}}
function own(u){try{return new URL(String(u),location.href).host===location.host}catch(e){return false}}
var SCT=/^(application\\/x-www-form-urlencoded|multipart\\/form-data|text\\/plain)$/,OKH=/^(accept|accept-language|content-type|content-language|user-agent|range|if-match|if-none-match|if-modified-since|if-unmodified-since|if-range|cache-control|pragma|x-requested-with|authorization|x-csrf-token|x-xsrf-token)$/,ASCII=/^[\\x20-\\x7e]*$/;
function ess(v){return String(v).split(';')[0].trim().toLowerCase()}
function unsafe(v){return v.length>128||/["():<>?@\\[\\\\\\]{}\\x7f]|[\\x00-\\x08\\x0a-\\x1f]/.test(v)}
function mine(u){try{var x=new URL(String(u),location.href);return x.host===location.host&&x.pathname.indexOf(P)===0}catch(e){return false}}
function plan(m,h,bt){var env={},keep=[],need=!/^(GET|HEAD|POST)$/.test(m),ct=null;
h.forEach(function(p){var k=String(p[0]).toLowerCase(),v=String(p[1]);
if(k==='content-type'){ct=v;if(SCT.test(ess(v))&&!unsafe(v)){keep.push([k,v]);return}}
else if((k==='accept'||k==='accept-language'||k==='content-language')&&!unsafe(v)){keep.push([k,v]);return}
need=true;if(OKH.test(k)&&ASCII.test(v))env[k]=env[k]?env[k]+', '+v:v});
if(ct===null&&bt&&!SCT.test(ess(bt))){need=true;if(ASCII.test(bt))env['content-type']=bt}
if(!need)return null;var m2=/^(GET|HEAD)$/.test(m)?m:'POST';
if(m2==='POST'&&(env['content-type']||(ct===null&&bt)))keep=keep.filter(function(p){return p[0]!=='content-type'}).concat([['content-type','text/plain;charset=UTF-8']]);
return{m:m2,h:keep,q:btoa(JSON.stringify({m:m,h:env})).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'')}}
function addQ(u,q){var x=new URL(String(u),location.href);x.search=(x.search?x.search+'&':'?')+'__nc='+q;return x.toString()}
function btype(b){return typeof Blob!=='undefined'&&b instanceof Blob?b.type:null}
var F=window.fetch;if(F)window.fetch=function(i,o){var R=typeof Request!=='undefined'&&i instanceof Request;if(R){var m=mapped(i.url);if(m!==i.url)i=new Request(m,i)}else if(i!=null){i=mapped(i)}
if(C&&own(R?i.url:i)){var ro={credentials:'include',referrerPolicy:'strict-origin',referrer:'about:client'};
if(R){var rh=[];i.headers.forEach(function(v,k){rh.push([k,v])});var rp=mine(i.url)&&plan(i.method.toUpperCase(),rh,null);
if(rp){var req=i,self=this;return req.arrayBuffer().then(function(b){return F.call(self,addQ(req.url,rp.q),Object.assign({method:rp.m,headers:rp.h,signal:req.signal,cache:req.cache,redirect:req.redirect,integrity:req.integrity,keepalive:req.keepalive},ro,rp.m==='POST'?{body:b}:{}))})}
i=new Request(i,ro)}else{o=Object.assign({},o);var p=null;if(mine(i)){try{var hh=[];new Headers(o.headers||{}).forEach(function(v,k){hh.push([k,v])});p=plan(String(o.method||'GET').toUpperCase(),hh,btype(o.body))}catch(e){p=null}}
if(p){i=addQ(i,p.q);o.method=p.m;o.headers=p.h;if(p.m!=='POST')delete o.body}Object.assign(o,ro)}}return F.call(this,i,o)};
var X=window.XMLHttpRequest&&XMLHttpRequest.prototype,xo=X&&X.open,xh=X&&X.setRequestHeader,xs=X&&X.send;if(xo){X.open=function(m,u){arguments[1]=mapped(u);var a=Array.prototype.slice.call(arguments);this.__nc=C&&mine(a[1])?{m:String(m).toUpperCase(),a:a,h:[]}:null;var r=xo.apply(this,arguments);if(C&&own(arguments[1]))try{this.withCredentials=true}catch(e){}return r};
X.setRequestHeader=function(k,v){if(this.__nc){this.__nc.h.push([k,v]);return}return xh.apply(this,arguments)};
X.send=function(b){var s=this.__nc;if(!s)return xs.apply(this,arguments);this.__nc=null;var p=plan(s.m,s.h,btype(b)),hs=s.h;if(p){var a=s.a.slice();a[0]=p.m;a[1]=addQ(a[1],p.q);xo.apply(this,a);try{this.withCredentials=true}catch(e){}hs=p.h;if(p.m!=='POST')b=null}for(var j=0;j<hs.length;j++)xh.call(this,hs[j][0],hs[j][1]);return xs.call(this,b)}}
var NB=navigator.sendBeacon;if(NB)navigator.sendBeacon=function(u,d){var v=mapped(u),t=btype(d);if(C&&mine(v)&&t&&!SCT.test(ess(t))&&ASCII.test(t)){v=addQ(v,btoa(JSON.stringify({m:'POST',h:{'content-type':t}})).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,''));d=new Blob([d],{type:'text/plain;charset=UTF-8'})}return NB.call(navigator,v,d)};
var E=window.EventSource;if(E){var N=function(u,o){var v=mapped(u);return new E(v,C&&own(v)?Object.assign({},o,{withCredentials:true}):o)};N.prototype=E.prototype;['CONNECTING','OPEN','CLOSED'].forEach(function(k){N[k]=E[k]});window.EventSource=N}
var W=window.WebSocket;if(W){var NW=function(u,p){var s=String(u);try{var x=new URL(s.replace(/^ws/,'http'),location.href);if(x.host===location.host){fix(x);if(x.pathname.indexOf('/ws/')!==0)x.pathname='/ws'+x.pathname;x.protocol=location.protocol==='https:'?'wss:':'ws:';s=x.toString()}}catch(e){}return p===undefined?new W(s):new W(s,p)};
NW.prototype=W.prototype;['CONNECTING','OPEN','CLOSING','CLOSED'].forEach(function(k){NW[k]=W[k]});window.WebSocket=NW}
/*__RELAY__*/})();`;

/**
 * For the edge-cookies mode: elements that fetch in CORS mode ask with
 * credentials, so the browser sends the front door's cookie. A crossorigin
 * attribute (empty or anonymous) on script, link, img, video or audio
 * becomes "use-credentials"; a module script or modulepreload link without
 * one gets it (their default sends no cookie from an opaque origin). Tags
 * are matched bounded and stop at the next < or >: linear on any page.
 */
export function credentialed(html: string): string {
  return html.replace(/<(script|link|img|video|audio)\b([^<>]{0,4096})>/gi, (tag, name: string, attrs: string) => {
    const cors =
      /(\s)crossorigin(?:\s{0,16}=\s{0,16}(?:"[^"<>]{0,32}"|'[^'<>]{0,32}'|[^\s"'<>=`]{1,32}))?(?=[\s/>]|$)/i;
    if (cors.test(attrs)) return `<${name}${attrs.replace(cors, '$1crossorigin="use-credentials"')}>`;
    const n = name.toLowerCase();
    const moduleScript = n === 'script' && /\stype\s{0,16}=\s{0,16}(["']?)module\1(?=[\s/>]|$)/i.test(attrs);
    const preload = n === 'link' && /\srel\s{0,16}=\s{0,16}(["']?)modulepreload\1(?=[\s/>]|$)/i.test(attrs);
    if (!moduleScript && !preload) return tag;
    const selfClose = attrs.endsWith('/');
    return `<${name}${selfClose ? attrs.slice(0, -1) : attrs} crossorigin="use-credentials"${selfClose ? '/' : ''}>`;
  });
}

/** `framed`: the app is shown under NanoClaw's bar (always, but in tests); `relay`: sandboxed there, so its writes go by the bar's page. */
export function withShim(html: string, base: string, credentials = false, relay = false, framed = true): string {
  const script = `<script>${SHIM_JS.replace('__PREFIX__', JSON.stringify(`${base}/`))
    .replace('__BARE__', JSON.stringify(`${bareOf(base)}/`))
    .replace('__CRED__', String(credentials))
    .replace('/*__RELAY__*/', () => (relay ? RELAY_SHIM_JS : '') + (framed ? AT_SHIM_JS : ''))}</script>`;
  // Bounded and stopped at the next tag: linear on any page (see rootPaths).
  const head = /<head\b[^<>]{0,1024}>/i;
  return head.test(html) ? html.replace(head, (h) => `${h}${script}`) : `${script}${html}`;
}

// ── responses ─────────────────────────────────────────────────────────────────

/**
 * The only app response headers passed on. Everything else is dropped: cookies
 * (kept in the jar), and any header that could act on NanoClaw's origin rather
 * than the app's page (Clear-Site-Data, Service-Worker-Allowed, NEL,
 * Report-To, Reporting-Endpoints, Accept-CH, Set-Login, Refresh, X-Accel-*,
 * HSTS, Alt-Svc, CORS, and WWW-Authenticate: a Basic/Digest challenge would
 * open the browser's own password dialog under NanoClaw's name). Our own CSP,
 * Referrer-Policy and nosniff are added.
 */
const KEEP_RESPONSE =
  /^(content-type|content-length|content-disposition|content-language|content-encoding|content-range|accept-ranges|cache-control|etag|last-modified|expires|location|vary|content-security-policy)$/i;
export const keptResponseHeader = (name: string): boolean => KEEP_RESPONSE.test(name.trim());
/** A cache may share an answer marked public; every answer here is one person's. */
const privateCache = (v: string): string => {
  const parts = v
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p && !/^(public|s-maxage=.*|immutable)$/i.test(p));
  return [...(parts.some((p) => /^(private|no-store)$/i.test(p)) ? [] : ['private']), ...parts].join(', ');
};

/**
 * The app's own CSP without frame-ancestors: who may frame it under /apps/ is
 * ours to say (always sent alongside), and an app that allows only itself
 * would otherwise never show under NanoClaw's bar. Pure.
 */
export const appCspKept = (csp: string): string =>
  csp
    .split(',')
    .map((policy) =>
      policy
        .split(';')
        .filter((d) => !/^\s*frame-ancestors(\s|$)/i.test(d))
        .join(';')
        .trim(),
    )
    .filter(Boolean)
    .join(', ');

/**
 * A page or style sheet as text, in the encoding a browser would read it in:
 * its byte order mark, its Content-Type, what it says itself, else UTF-8. It
 * is always sent on as UTF-8. Pure.
 */
export function decodeText(body: Buffer, contentType: string, kind: 'html' | 'css'): string {
  const head = body.subarray(0, 1024).toString('latin1');
  const own = kind === 'css' ? /^@charset "([^"]+)";/ : /<meta\b[^>]*?\bcharset\s*=\s*["']?\s*([\w.:-]+)/i;
  const label =
    (/^\xfe\xff/.test(head) && 'utf-16be') ||
    (/^\xff\xfe/.test(head) && 'utf-16le') ||
    (/^\xef\xbb\xbf/.test(head) && 'utf-8') ||
    /;\s*charset\s*=\s*"?([\w.:-]+)/i.exec(contentType)?.[1] ||
    // Read as ASCII to get here, so it cannot be UTF-16, whatever it says (browsers do the same).
    own.exec(head)?.[1]?.replace(/^utf-?16.*$/i, 'utf-8');
  try {
    return new TextDecoder(label || 'utf-8').decode(body);
  } catch {
    return body.toString('utf-8'); // a name no decoder knows
  }
}

/** Headers on every response under /apps/, ours or the app's. */
function appHeaders(req: IncomingMessage): Record<string, string> {
  const h: Record<string, string> = {
    'Content-Security-Policy': sandboxCsp(),
    'Referrer-Policy': appPathsEdgeCookies() ? 'strict-origin' : 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    // Framed by NanoClaw's own page (app-bar.ts), never by another site (clickjacking).
    'X-Frame-Options': 'SAMEORIGIN',
    // The app's page has an opaque origin: its own requests come from "null".
    'Cross-Origin-Resource-Policy': 'cross-origin',
  };
  // Answers depend on the token, never on cookies: the app's opaque page may read them.
  if (req.headers.origin === 'null') {
    h['Access-Control-Allow-Origin'] = 'null';
    h['Access-Control-Allow-Credentials'] = 'true';
    h['Vary'] = 'Origin';
  }
  return h;
}

function clearNanoClawHeaders(res: ServerResponse): void {
  for (const h of [
    'Content-Security-Policy',
    'X-Frame-Options',
    'Referrer-Policy',
    'Access-Control-Allow-Origin',
    'Access-Control-Allow-Methods',
    'Access-Control-Allow-Headers',
    'Vary',
  ])
    res.removeHeader(h);
}

function sendApp(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  text: string,
  extra: Record<string, string> = {},
): true {
  clearNanoClawHeaders(res);
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...appHeaders(req),
    ...extra,
  });
  res.end(req.method === 'HEAD' ? undefined : text);
  return true;
}

/** One line per /apps/ request when WEBCHAT_APP_PATHS_LOG=1. Never logs the token. */
function trace(req: IncomingMessage, name: string, outcome: string, extra: Record<string, unknown> = {}): void {
  if (process.env.WEBCHAT_APP_PATHS_LOG !== '1') return;
  log.info('App path', { method: req.method, app: name, outcome, ...extra });
}

const rawPathOf = (req: IncomingMessage): { path: string; query: string } => {
  const raw = req.url ?? '/';
  const q = raw.indexOf('?');
  return q < 0 ? { path: raw, query: '' } : { path: raw.slice(0, q), query: raw.slice(q) };
};

const target = (route: GatewayRoute): { host: string; port: number } => ({
  host: route.target.slice(0, route.target.lastIndexOf(':')),
  port: Number(route.target.slice(route.target.lastIndexOf(':') + 1)),
});

const isNavigation = (req: IncomingMessage): boolean =>
  (req.method === 'GET' || req.method === 'HEAD') &&
  (String(req.headers['sec-fetch-mode'] ?? '') === 'navigate' ||
    (!req.headers['sec-fetch-mode'] && String(req.headers.accept ?? '').includes('text/html')));

/** What a browser shows as a page that can draw anything: HTML, and XML (XHTML and SVG run scripts too). */
const PAGE_TYPE = /^\s*(text\/html|(text|application)\/xml|[a-z]+\/[\w.-]+\+xml)\s*(;|$)/i;

/** A page load in the frame under the bar: it can't be sent to the entry page. */
const isFramed = (req: IncomingMessage): boolean => req.headers['sec-fetch-dest'] === 'iframe';

/**
 * A page load the browser itself says is a page of its own (Sec-Fetch-Dest,
 * which no script can set): one with a token in its address goes back under
 * the bar, so the token leaves the address bar. Not without that header (an
 * older browser could be loading the frame: it would loop).
 */
const isOwnPageLoad = (req: IncomingMessage): boolean =>
  isNavigation(req) && req.headers['sec-fetch-dest'] === 'document';

const authDeps = { isOwner, isGlobalAdmin, canAccessRoom: canAccessRoomRef };

/** Headers NanoClaw sets on every request to the app. */
function forwardHeaders(
  req: IncomingMessage,
  route: GatewayRoute,
  caller: Caller & { displayName: string },
  base: string,
  appPath: string,
): Record<string, string> {
  const view = publicView(req);
  const out: Record<string, string> = {
    ...identityHeaders(route.hostname, 'apps', caller),
    host: route.hostname,
    'x-forwarded-host': view.host,
    'x-forwarded-proto': view.proto,
    'x-forwarded-for': view.client,
    // Never the token: the shim and rewrites map this prefix to the page's own.
    'x-forwarded-prefix': bareOf(base),
  };
  const jar = cookieHeader(route.id, caller.userId, appPath);
  if (jar) out.cookie = jar;
  return out;
}

/** A request from a page of this origin (never another site, never an opaque "null" page). */
function fromThisOrigin(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin') return false;
  const o = req.headers.origin;
  if (typeof o !== 'string' || o === 'null') return false;
  try {
    const u = new URL(o);
    const v = publicView(req);
    return u.host === v.host && u.protocol === `${v.proto}:`;
  } catch {
    return false;
  }
}

/**
 * GET /app-open/<name>/… — the signed-in way into an app: NanoClaw's normal
 * sign-in applies here (this path is not excluded from the sign-in proxy).
 * Mints the person's token and answers NanoClaw's page around the app
 * (app-bar.ts), which frames /apps/<name>/~<token>/…; a cross-site arrival
 * lands on the app's front page. Every such page is cut off from its opener
 * (coopFor). Returns false for other
 * paths (or when off).
 */
export async function handleAppEntry(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const { path: rawPath, query } = rawPathOf(req);
  if (!rawPath.startsWith(APP_ENTRY_PREFIX) || !appPathsEnabled()) return false;
  const done = (status: number, text: string, extra: Record<string, string> = {}): true => {
    res.writeHead(status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      ...extra,
    });
    res.end(text);
    return true;
  };
  const m = ENTRY_RE.exec(rawPath);
  // A `~` right after the name is the token's place under /apps/, never an app's page.
  if (m?.[2]?.startsWith('/~')) return done(404, 'Not found');
  if (req.method !== 'GET' && req.method !== 'HEAD') return done(405, 'Method not allowed', { Allow: 'GET, HEAD' });
  if (unsafeAppPath(rawPath)) return done(400, 'Bad path');
  if (!m) return done(404, 'Not found');
  const [, name] = m;
  // Only a page load gets a token: never a fetch, a frame or an opaque page.
  const dest = String(req.headers['sec-fetch-dest'] ?? '');
  if ((dest && dest !== 'document') || req.headers.origin === 'null')
    return (trace(req, name, `entry: refused (${dest || 'no dest'})`), done(403, 'Reload the page.'));
  const route = routeForName(name, await listRoutes());
  if (!route) return done(404, 'This app is not published.');
  const auth = await authenticateRequest(req);
  if (!auth.ok || auth.source === 'bearer' || auth.source === 'localhost') {
    trace(req, name, 'entry: not signed in');
    if (oidcLoginEnabled())
      return done(302, '', { Location: `${LOGIN_PATH}?${new URLSearchParams({ next: `${rawPath}${query}` })}` });
    return done(401, 'Sign in to NanoClaw first, then open the app again.');
  }
  const caller = { userId: auth.userId, displayName: auth.displayName, source: auth.source };
  const decision = await authorize(route, caller, authDeps);
  if (!decision.ok) {
    audit({
      type: 'gateway.deny',
      actor: `human:${caller.userId}`,
      effect: 'deny',
      reason: decision.reason,
      detail: { route: route.id, via: 'path' },
    });
    return done(403, `${caller.displayName} has no access to this app.`);
  }
  // Another site may link to the app, not into it.
  const site = String(req.headers['sec-fetch-site'] ?? 'none');
  const fromHere = site === 'same-origin' || site === 'none';
  const rest = fromHere ? (m[2] ?? '/') : '/';
  const at = `${rest}${fromHere ? query : ''}`;
  const v = publicView(req);
  trace(req, name, 'entry: token minted', { user: caller.userId });
  const page = {
    name,
    base: `/apps/${name}/~${mintAppToken(route.id, caller)}`,
    rest: at,
    sandbox: sandboxTokens(),
    relay: appRelayOn(),
  };
  return ownPage(req, res, appPage(page), {
    'Content-Security-Policy': appPageCsp(`${v.proto}://${v.host}`, name, frameKind(page)),
    'Cross-Origin-Opener-Policy': coopFor(req),
    Vary: 'User-Agent, Sec-CH-UA',
  });
}

/**
 * Chromium from 134 knows `noopener-allow-popups`: the page is cut off from
 * whoever opened it, this origin's pages included, and the app's own popups
 * keep working. A browser that doesn't (Firefox, Safari) would ignore it and
 * leave the page open to its opener, so it gets `same-origin` instead, which
 * all of them know: no opener keeps a hold on it unless it is a page of this
 * origin with `same-origin` too, and none of NanoClaw's pages is. (The app's
 * popups then open without a way back to it.) Either way the app's token in
 * this page never reaches the page that opened it. Guessing wrong (a forged
 * User-Agent) only falls back to `same-origin`, or harms that browser alone.
 */
export const COOP_NO_OPENER = 'noopener-allow-popups';
export const COOP_FALLBACK = 'same-origin';
export function coopFor(req: IncomingMessage): string {
  const ch = String(req.headers['sec-ch-ua'] ?? '');
  const ua = String(req.headers['user-agent'] ?? '');
  const v =
    /"Chromium";\s*v="(\d+)"/.exec(ch)?.[1] ??
    (/\bFirefox\/|\bFxiOS\//.test(ua) ? null : /\bChrome\/(\d+)\./.exec(ua)?.[1]);
  return v && Number(v) >= 134 ? COOP_NO_OPENER : COOP_FALLBACK;
}

/** NanoClaw's page around an app (app-bar.ts): only its own scripts, never framed. */
function ownPage(req: IncomingMessage, res: ServerResponse, html: string, extra: Record<string, string>): true {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    // Not no-referrer: the front door refuses a write without one.
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    ...extra,
  });
  res.end(req.method === 'HEAD' ? undefined : html);
  return true;
}

/** Serve /apps/<name>/… Returns false for any other path (or when off). */
export async function handleAppPath(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const { path: rawPath, query } = rawPathOf(req);
  if (!appPathsEnabled()) return false;
  // /ws/apps/ is for the app's WebSockets only (ws.ts): a plain request there is no one's.
  if (rawPath === '/ws/apps' || rawPath.startsWith('/ws/apps/')) return sendApp(req, res, 400, 'WebSocket only');
  if (!rawPath.startsWith(APP_PATH_PREFIX)) return false;
  if (unsafeAppPath(rawPath)) return sendApp(req, res, 400, 'Bad path');
  const m = PATH_RE.exec(rawPath);
  if (!m) return sendApp(req, res, 404, 'Not found');
  const [, name] = m;
  const prefix = `/apps/${name}`;
  if (!m[2]) return sendApp(req, res, 308, '', { Location: `${prefix}/${query}` });
  const route = routeForName(name, await listRoutes());
  if (!route) return (trace(req, name, 'not published'), sendApp(req, res, 404, 'This app is not published.'));

  // The public key X-NanoClaw-Identity verifies against: the same for every app, and no secret.
  if (m[2] === '/.nanoclaw/jwks.json' && (req.method === 'GET' || req.method === 'HEAD'))
    return sendApp(req, res, 200, JSON.stringify(jwks()), { 'Content-Type': 'application/json' });
  // No service worker under /apps/: one would outlive the app's token.
  if (req.headers['service-worker'] !== undefined) return sendApp(req, res, 403, 'Not allowed.');
  const t = TOKEN_RE.exec(m[2]);
  // A page of its own (not in the bar's frame): never served without a token from another site's link.
  const top = isNavigation(req) && !isFramed(req);
  const entry = (rest: string): true =>
    sendApp(req, res, 302, '', { Location: `${APP_ENTRY_PREFIX}${name}${rest}${query}` });
  if (!t) {
    // No token: the signed-in way in. Nothing else under /apps/ answers without one.
    // A page load goes there; any other request is refused.
    // (Browsers say which it is; a client that doesn't is sent there too.)
    const load = top || !req.headers['sec-fetch-mode'];
    if (load && (req.method === 'GET' || req.method === 'HEAD')) return (trace(req, name, 'to entry'), entry(m[2]));
    return sendApp(req, res, 401, 'Reload the page.');
  }
  const token = t[1];
  const rest = t[2] ?? '/';
  const check = await verifyAppToken(token, route.id);
  if (!check.ok) {
    trace(req, name, `token ${check.reason}`);
    if (isFramed(req)) return sendApp(req, res, 401, 'Reload the page.');
    if (isNavigation(req)) return entry(rest);
    return sendApp(req, res, 401, check.reason === 'expired' ? 'This page has expired: reload it.' : 'Not allowed');
  }
  const caller: Caller & { displayName: string } = {
    userId: check.claims.u,
    displayName: check.claims.n,
    source: check.claims.s,
  };
  // The allow list as it is now, not as it was when the token was minted.
  const decision = await authorize(route, caller, authDeps);
  if (!decision.ok) return (trace(req, name, 'no access'), sendApp(req, res, 403, 'No access to this app.'));
  // An app people open is renewed before it expires.
  if (route.allow.workloadApp !== undefined) void noteOpened(route.allow.workloadApp);
  const base = `${prefix}/~${token}`;

  const envelope = appPathsEdgeCookies() ? readEnvelope(query, req.method) : null;
  if (envelope && !envelope.ok) return (trace(req, name, 'bad envelope'), sendApp(req, res, 400, 'Bad request.'));
  const method = envelope ? envelope.method : (req.method ?? 'GET');
  const appQuery = envelope ? envelope.query : query;

  if (req.method === 'OPTIONS' && req.headers['access-control-request-method']) {
    const asked = String(req.headers['access-control-request-method']).toUpperCase();
    const headers = String(req.headers['access-control-request-headers'] ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => ALLOW_REQUEST.test(s));
    return sendApp(req, res, 204, '', {
      'Access-Control-Allow-Methods': /^(GET|HEAD|POST|PUT|PATCH|DELETE)$/.test(asked) ? asked : 'GET',
      'Access-Control-Allow-Headers': headers.join(', '),
      'Access-Control-Max-Age': '600',
    });
  }
  // No renewal from a token: an expired one sends a page load back to
  // /app-open/, which signs the person in again before minting another.

  const navigation = isNavigation(req);
  const headers: Record<string, string> = {
    ...allowedRequestHeaders(req.headers, { proxied: viaTrustedProxy(req) }),
    ...forwardHeaders(req, route, caller, base, rest),
    // Pages are rewritten: ask for them uncompressed.
    'accept-encoding': 'identity',
    // The real content type and the app's headers (validated in readEnvelope).
    ...(envelope ? envelope.headers : {}),
  };
  // A body without a length is sent on chunked. Node does not frame one by itself
  // for GET, HEAD, DELETE or OPTIONS: the app would read it as a second request,
  // with whatever identity headers its sender wrote.
  if (req.headers['transfer-encoding'] !== undefined) {
    delete headers['content-length'];
    headers['transfer-encoding'] = 'chunked';
  }
  // A page is always fetched and rewritten fresh.
  if (navigation) {
    delete headers['if-none-match'];
    delete headers['if-modified-since'];
  }
  const { host, port } = target(route);
  // A sleeping stack: its wake starts (once), and the request is told so at
  // once rather than waiting on the tunnel.
  const starting = (note?: boolean | string): true =>
    sendApp(
      req,
      res,
      503,
      navigation
        ? startingPage(`${base}${rest}`, appQuery, Date.now(), typeof note === 'string' ? note : undefined)
        : 'Starting…\n',
      {
        'Content-Type': navigation ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8',
        'Retry-After': '3',
      },
    );
  const wakingNote = await workloadWaking(host);
  if (wakingNote) {
    trace(req, name, 'starting', { user: caller.userId });
    return starting(wakingNote);
  }
  // Asleep and its wake just failed (no room, or it would not start): said, not dialled.
  const down = await workloadDown(host);
  if (down) {
    trace(req, name, 'could not start', { user: caller.userId });
    const reason = typeof down === 'string' ? down : null;
    return sendApp(
      req,
      res,
      503,
      navigation ? downPage(`${base}${rest}${stripStartParam(appQuery)}`, reason) : 'Could not start.\n',
      {
        'Content-Type': navigation ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8',
        'Retry-After': '300',
      },
    );
  }
  const tunnel = await workloadTunnel(host, port);
  const locCtx: LocationContext = { base, name, appHost: route.hostname, ownHosts: ownHosts(req), requestPath: rest };
  // The route's upload limit (Caddy enforces it on the app's own host).
  const maxUpload = route.maxUploadMb ? route.maxUploadMb * 1024 * 1024 : null;
  if (maxUpload !== null && Number(req.headers['content-length'] ?? 0) > maxUpload)
    return (trace(req, name, 'upload too large'), sendApp(req, res, 413, 'Too large.', { Connection: 'close' }));
  const slotKey = `${caller.userId}\n${route.id}`;
  // One person can't hold every connection to the app (or this process's sockets).
  const upstreamFree = await takeUpstreamSlot(slotKey);
  if (!upstreamFree) {
    trace(req, name, 'busy (requests)', { user: caller.userId });
    return sendApp(req, res, 503, 'Busy: try again.', { 'Retry-After': '2' });
  }
  // Gone while this waited: 'close' has been and gone, and nothing else would give the slot back.
  if (res.destroyed) return (upstreamFree(), true);
  res.once('close', upstreamFree);

  await new Promise<void>((resolve) => {
    const up = http.request(
      {
        host,
        port,
        method,
        path: `${rest}${stripStartParam(appQuery)}`,
        // Not "close" (Node's for a connection of its own): an app that refuses a large upload early
        // would then hang up on it, and the visitor would see that instead of the refusal.
        headers: tunnel ? headers : { ...headers, connection: 'keep-alive' },
        timeout: UPSTREAM_TIMEOUT_MS,
        // A connection of its own: no two people's requests ever share one.
        ...(tunnel ? { createConnection: () => tunnel() as never } : { agent: false }),
      },
      (r) => {
        try {
          answer(r);
        } catch (err) {
          // Thrown here, it would be uncaught and end the process.
          r.destroy();
          badAnswer(String(err).slice(0, 200));
        }
      },
    );
    const badAnswer = (why: string): void => {
      log.warn('App path: the answer could not be passed on', { app: name, route: route.id, why });
      if (res.headersSent) res.destroy();
      else sendApp(req, res, 502, 'The app gave a bad answer.');
      resolve();
    };
    // "Switching protocols" to a plain request: nothing to pass on.
    up.on('upgrade', (_r, s) => {
      s.destroy();
      badAnswer('unasked upgrade');
    });
    const answer = (r: IncomingMessage): void => {
      // Until a handler of its own is on (a page may wait for a slot), a broken answer must not be uncaught.
      r.on('error', () => undefined);
      const status = r.statusCode ?? 0;
      if (status < 200 || status > 599) throw new Error(`status ${status}`);
      storeCookies(route.id, caller.userId, r.headers['set-cookie'], rest);
      const out: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && keptResponseHeader(k)) out[k] = v;
      // Every answer here is one person's: never shared, and kept nowhere unless the app says how.
      out['cache-control'] =
        typeof out['cache-control'] === 'string' ? privateCache(out['cache-control']) : 'private, no-store';
      if (typeof r.headers.location === 'string') {
        const loc = rewriteLocation(r.headers.location, locCtx);
        if (loc === null) {
          r.resume();
          log.warn('App path: refused a redirect out of the app', { app: name, route: route.id });
          sendApp(req, res, 502, 'The app tried to redirect somewhere it may not.');
          return resolve();
        }
        if (!loc.startsWith('/')) {
          // Off NanoClaw's host: a page of ours that says where, never a redirect of its own.
          r.resume();
          trace(req, name, 'leaving page', { user: caller.userId });
          sendApp(req, res, 200, leavingPage(loc), { 'Content-Type': 'text/html; charset=utf-8' });
          return resolve();
        }
        out.location = loc;
      }
      const ours = appHeaders(req);
      const appCsp = [r.headers['content-security-policy'] ?? []].flat().map(appCspKept).filter(Boolean);
      // Ours goes alongside any the app sends: browsers enforce every policy.
      out['content-security-policy'] = [ours['Content-Security-Policy'], ...appCsp];
      for (const [k, v] of Object.entries(ours)) if (k !== 'Content-Security-Policy') out[k.toLowerCase()] = v;
      clearNanoClawHeaders(res);
      const type = String(r.headers['content-type'] ?? '');
      // A page opened on its own (a new tab): under the bar, its token out of the address bar
      // (only when the browser says so). A file or a download is served as it is.
      if (
        isOwnPageLoad(req) &&
        PAGE_TYPE.test(type) &&
        !/^attachment/i.test(String(out['content-disposition'] ?? ''))
      ) {
        r.destroy();
        entry(rest);
        return resolve();
      }
      const rewrite =
        method !== 'HEAD' && !r.headers['content-encoding']
          ? /^text\/html/i.test(type)
            ? 'html'
            : /^text\/css/i.test(type)
              ? 'css'
              : null
          : null;
      if (rewrite) {
        if (Number(r.headers['content-length'] ?? 0) > MAX_REWRITE_BYTES) {
          r.destroy();
          log.warn('App path: page too large to rewrite', { app: name, route: route.id, limit: MAX_REWRITE_BYTES });
          sendApp(req, res, 502, 'This page is too large to open here.');
          return resolve();
        }
        // The response stays unread (nothing buffered) until a slot is free.
        void takeRewriteSlot(slotKey).then((free) => {
          if (!free) {
            r.destroy();
            trace(req, name, 'busy', { user: caller.userId });
            sendApp(req, res, 503, 'Busy: try again.', { 'Retry-After': '2' });
            return resolve();
          }
          // Gone while this waited: its end was missed.
          if (r.destroyed || res.destroyed) {
            free();
            r.destroy();
            res.destroy();
            return resolve();
          }
          let settled = false;
          const finish = (status: number | null, message = ''): void => {
            if (settled) return;
            settled = true;
            clearTimeout(deadline);
            free();
            if (status !== null) {
              r.destroy();
              if (res.headersSent) res.destroy();
              else sendApp(req, res, status, message);
            }
            resolve();
          };
          const tooBig = (): void => {
            log.warn('App path: page too large to rewrite', { app: name, route: route.id, limit: MAX_REWRITE_BYTES });
            finish(502, 'This page is too large to open here.');
          };
          const deadline = setTimeout(() => {
            log.warn('App path: page too slow to arrive', { app: name, route: route.id });
            finish(504, 'The app is too slow.');
          }, timing.rewriteDeadlineMs);
          deadline.unref?.();
          const chunks: Buffer[] = [];
          let size = 0;
          r.on('data', (c: Buffer) => {
            if (settled) return;
            size += c.length;
            if (size > MAX_REWRITE_BYTES) return tooBig();
            chunks.push(c);
          });
          r.on('end', () => void endRewrite().catch(() => finish(502, 'This page could not be opened here.')));
          const endRewrite = async (): Promise<void> => {
            if (settled) return;
            let body: Buffer;
            let embedded = 0;
            try {
              let text = decodeText(Buffer.concat(chunks), type, rewrite);
              chunks.length = 0;
              // Edge cookies: the browser fetches fonts without credentials, so
              // the front door's sign-in stops them. Put the app's own fonts in
              // the sheet (fetched from its upstream as this person). Their
              // bytes have their own cap (FONT_SHEET_MAX_CHARS), on top of
              // MAX_REWRITTEN_BYTES; a font that does not fit stays a URL.
              if (rewrite === 'css' && appPathsEdgeCookies()) {
                const sheetPath = rest;
                const fonts = await embedFonts(
                  text,
                  (ref) => appPathOf(ref, sheetPath, route.hostname),
                  (path) =>
                    fetchAppFont(
                      {
                        routeId: route.id,
                        host,
                        port,
                        tunnel,
                        headers: (p) => ({
                          ...allowedRequestHeaders(req.headers, { proxied: viaTrustedProxy(req) }),
                          ...forwardHeaders(req, route, caller, base, p),
                        }),
                      },
                      path,
                    ),
                  {
                    perFont: FONT_MAX_BYTES,
                    perSheet: FONT_SHEET_MAX_CHARS,
                    stopAt: Date.now() + timing.rewriteDeadlineMs / 2,
                  },
                );
                if (settled) return;
                text = fonts.css;
                embedded = fonts.embedded;
                if (embedded) trace(req, name, `fonts embedded (${embedded} chars)`, { user: caller.userId });
              }
              text = rootPaths(text, base, route.hostname, rewrite, MAX_REWRITTEN_BYTES + embedded);
              if (rewrite === 'html') {
                const cred = appPathsEdgeCookies();
                text = withShim(cred ? credentialed(text) : text, base, cred, cred && appRelayOn());
              }
              body = Buffer.from(text, 'utf-8');
            } catch (err) {
              if (err instanceof RewriteTooLarge) return tooBig();
              log.warn('App path: rewrite failed', { app: name, err: String(err).slice(0, 200) });
              return finish(502, 'This page could not be opened here.');
            }
            if (body.length > MAX_REWRITTEN_BYTES + embedded + 64 * 1024) return tooBig();
            delete out['content-length'];
            delete out['etag'];
            delete out['last-modified'];
            out['content-length'] = String(body.length);
            out['content-type'] = `text/${rewrite}; charset=utf-8`;
            if (rewrite === 'html') out['cache-control'] = 'no-store';
            trace(req, name, `forwarded ${r.statusCode} (${rewrite})`, { user: caller.userId });
            res.writeHead(status, out);
            res.end(body);
            finish(null);
          };
          r.on('error', () => finish(502, 'The app is not answering.'));
        });
        return;
      }
      trace(req, name, `forwarded ${r.statusCode}`, {
        user: caller.userId,
        // A write from the relay's page has NanoClaw's origin; straight from the sandbox, "null".
        ...(appRelayOn() && method !== 'GET' && method !== 'HEAD' ? { as: method, relay: fromThisOrigin(req) } : {}),
      });
      res.writeHead(status, out);
      r.pipe(res);
      r.on('end', resolve);
      r.on('error', () => (res.destroy(), resolve()));
    };
    let uploadTooLarge = false;
    up.on('timeout', () => up.destroy(new Error('timed out')));
    // `timeout` does nothing on a tunnel (it is no net.Socket): the same limit, until it answers.
    if (tunnel) {
      const late = setTimeout(() => up.destroy(new Error('timed out')), UPSTREAM_TIMEOUT_MS);
      late.unref?.();
      up.once('response', () => clearTimeout(late));
      up.once('close', () => clearTimeout(late));
    }
    up.on('error', (err) => {
      if (uploadTooLarge) {
        if (!res.headersSent) sendApp(req, res, 413, 'Too large.', { Connection: 'close' });
        else res.destroy();
        return resolve();
      }
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return resolve();
      }
      // Just woken and not listening yet: starting, not dead.
      void workloadJustStarted(host)
        .catch(() => false)
        .then((justStarted) => {
          // Answered while this asked (a page cut off half-way has its own answer).
          if (res.headersSent || res.destroyed) return resolve();
          if (justStarted) {
            trace(req, name, 'starting (not listening yet)', { user: caller.userId });
            starting(justStarted);
          } else {
            log.warn('App path: upstream failed', { route: route.id, err: String(err).slice(0, 200) });
            sendApp(req, res, 502, 'The app is not answering.');
          }
          resolve();
        });
    });
    if (maxUpload !== null) {
      // A body without a length (chunked) is counted as it goes.
      let sent = 0;
      req.on('data', (c: Buffer) => {
        sent += c.length;
        if (sent > maxUpload && !uploadTooLarge) {
          uploadTooLarge = true;
          trace(req, name, 'upload too large', { user: caller.userId });
          req.unpipe(up);
          up.destroy(new Error('upload too large'));
        }
      });
    }
    // The browser went away: so does the app's side (a stream would hold its slot for good).
    res.once('close', () => {
      if (!res.writableFinished) up.destroy();
    });
    req.pipe(up);
  });
  upstreamFree();
  return true;
}

/**
 * The app's answer to a WebSocket handshake, checked: CRLF lines only, every
 * byte printable (or tab), status `HTTP/1.1 101`. Only the handshake's own
 * headers are kept; Set-Cookie goes to the jar. Null: refuse. Pure.
 */
export function parseHandshake(head: string): { headers: Array<[string, string]>; cookies: string[] } | null {
  const lines = head.split('\r\n');
  if (!/^HTTP\/1\.1 101 [\t\x20-\x7e]*$/.test(lines[0])) return null;
  const headers: Array<[string, string]> = [];
  const cookies: string[] = [];
  for (const line of lines.slice(1)) {
    // A bare CR or LF (or any other control byte) could start a header of its own.
    if (!/^[\t\x20-\x7e]*$/.test(line)) return null;
    const colon = line.indexOf(':');
    if (colon <= 0) return null;
    const k = line.slice(0, colon).trim().toLowerCase();
    const v = line.slice(colon + 1).trim();
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(k)) return null;
    if (k === 'set-cookie') cookies.push(v);
    else if (/^(upgrade|connection|sec-websocket-accept|sec-websocket-protocol|sec-websocket-extensions)$/.test(k))
      headers.push([k, v]);
  }
  return { headers, cookies };
}

/**
 * May an open app socket stay open? Its token (cap, sign-outs), the route
 * (still published, same one), the person (still a user) and the allow list
 * as they are now.
 */
async function socketStillAllowed(
  name: string,
  routeId: string,
  claims: AppTokenClaims,
  caller: Caller,
): Promise<boolean> {
  if (!(await stillLive(claims))) return false;
  const route = routeForName(name, await listRoutes());
  if (!route || route.id !== routeId) return false;
  if (!(await getUser(caller.userId))) return false;
  return (await authorize(route, caller, authDeps)).ok;
}

/**
 * WebSockets for /apps/: /ws/apps/<name>/~<token>/<path> (the edge passes
 * upgrades under /ws only; the page shim sends them there) or
 * /apps/<name>/~<token>/<path>. The token is the only credential, as for
 * every other request; the connection is then joined to the app's own socket
 * at <path>. Returns false for other paths.
 */
export async function handleAppSocket(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<boolean> {
  const { path: rawPath, query } = rawPathOf(req);
  if (!(rawPath.startsWith('/ws/apps/') || rawPath.startsWith('/apps/')) || !appPathsEnabled()) return false;
  const refuse = (status: string): true => {
    socket.write(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    socket.destroy();
    return true;
  };
  if (unsafeAppPath(rawPath)) return refuse('400 Bad Request');
  const m = SOCKET_RE.exec(rawPath);
  const t = m ? TOKEN_RE.exec(m[2]) : null;
  if (!m) return refuse('404 Not Found');
  const [, name] = m;
  const route = routeForName(name, await listRoutes());
  if (!route) return refuse('404 Not Found');
  if (!t) return refuse('401 Unauthorized');
  const check = await verifyAppToken(t[1], route.id);
  if (!check.ok) return refuse('401 Unauthorized');
  const claims = check.claims;
  const caller: Caller & { displayName: string } = {
    userId: claims.u,
    displayName: claims.n,
    source: claims.s,
  };
  if (!(await authorize(route, caller, authDeps)).ok) return refuse('403 Forbidden');
  const rest = t[2] ?? '/';
  const base = `/apps/${name}/~${t[1]}`;

  const headers: Record<string, string> = {
    ...allowedRequestHeaders(req.headers, { socket: true, proxied: viaTrustedProxy(req) }),
    ...forwardHeaders(req, route, caller, base, rest),
    upgrade: 'websocket',
    connection: 'Upgrade',
  };
  const { host, port } = target(route);
  if ((await workloadWaking(host)) || (await workloadDown(host))) return refuse('503 Service Unavailable');
  const tunnel = await workloadTunnel(host, port);
  // Gone while this waited: 'close' has been and gone, and nothing would close the app's side.
  if (socket.destroyed) return true;
  if (route.allow.workloadApp !== undefined) void noteOpened(route.allow.workloadApp);
  const socketFree = socketSlots.takeNow(`${caller.userId}\n${route.id}`, route.id);
  if (!socketFree)
    return (trace(req, name, 'busy (sockets)', { user: caller.userId }), refuse('503 Service Unavailable'));
  socket.once('close', socketFree);
  const up: Duplex = tunnel ? tunnel() : net.connect({ host, port });
  const fail = (): void => {
    clearTimeout(handshakeTimer);
    up.destroy();
    socket.destroy();
  };
  // Anything but a clean 101 from the app: a fixed refusal, both sides closed.
  let answered = false;
  const refuseHandshake = (why: string): void => {
    if (answered) return;
    answered = true;
    trace(req, name, `socket: ${why}`, { user: caller.userId });
    socket.write(
      `HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\nContent-Security-Policy: ${sandboxCsp()}\r\n\r\n`,
    );
    fail();
  };
  const handshakeTimer = setTimeout(() => refuseHandshake('app did not answer in time'), timing.handshakeMs);
  handshakeTimer.unref?.();
  up.once('error', () => {
    trace(req, name, 'socket: app not answering', { user: caller.userId });
    fail();
  });
  socket.once('error', fail);
  const joined = (): void => {
    trace(req, name, 'socket joined', { user: caller.userId });
    const lines = [`GET ${rest}${query} HTTP/1.1`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
    up.write(`${lines.join('\r\n')}\r\n\r\n`);
    // The app's handshake answer is not passed on: a fixed status line and
    // the handshake's own headers are, after checking every byte of it.
    let buf = Buffer.alloc(0);
    const onHead = (c: Buffer): void => {
      buf = Buffer.concat([buf, c]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) {
        if (buf.length > 16 * 1024) refuseHandshake('handshake too long');
        return;
      }
      up.off('data', onHead);
      clearTimeout(handshakeTimer);
      const answer = parseHandshake(buf.subarray(0, end).toString('latin1'));
      if (!answer) return refuseHandshake('bad handshake answer');
      storeCookies(route.id, caller.userId, answer.cookies, rest);
      socket.write(
        `${['HTTP/1.1 101 Switching Protocols', ...answer.headers.map(([k, v]) => `${k}: ${v}`)].join('\r\n')}\r\n\r\n`,
      );
      const tail = buf.subarray(end + 4);
      if (tail.length) socket.write(tail);
      up.pipe(socket);
      // Only now: before its 101, the app would read the browser's bytes as another request.
      if (head.length) up.write(head);
      socket.pipe(up);
    };
    up.on('data', onHead);
  };
  if (tunnel) setImmediate(joined);
  else up.once('connect', joined);
  // A socket lives no longer than its token: closed at the token's cap, and
  // within SOCKET_RECHECK_MS of the person signing out.
  const recheck = setInterval(() => {
    void socketStillAllowed(name, route.id, claims, caller)
      .then((live) => {
        if (!live) {
          trace(req, name, 'socket closed: token ended', { user: caller.userId });
          fail();
        }
      })
      .catch(() => undefined);
  }, socketRecheckMs);
  recheck.unref?.();
  const capTimer = setTimeout(fail, Math.max(0, claims.i + TOKEN_MAX_MS - Date.now()));
  capTimer.unref?.();
  const stop = (): void => {
    socketFree();
    clearInterval(recheck);
    clearTimeout(capTimer);
  };
  up.on('close', () => {
    stop();
    socket.destroy();
  });
  socket.on('close', () => {
    stop();
    up.destroy();
  });
  return true;
}
