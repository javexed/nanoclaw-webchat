/**
 * Cookies an app on an /apps/ path sets, kept on NanoClaw's side (paths.ts).
 *
 * The browser never receives an app's Set-Cookie: it would land on NanoClaw's
 * own origin. NanoClaw keeps the cookies per (person, route) instead and adds
 * them to that person's later requests to that app. Path, Expires and Max-Age
 * are honoured (paths are the app's own, without the /apps/<name>/~<token>
 * prefix); Domain, Secure, HttpOnly and SameSite are ignored. In memory: a
 * restart signs people out of their apps. Bounded in size.
 */

interface JarCookie {
  name: string;
  value: string;
  path: string;
  /** ms epoch; null = until the jar goes. */
  expires: number | null;
}

const MAX_JARS = 5000;
const MAX_COOKIES = 50;
const MAX_COOKIE_BYTES = 4096;
const MAX_JAR_BYTES = 16 * 1024;

const jars = new Map<string, JarCookie[]>();
const jarKey = (routeId: string, userId: string): string => `${routeId}\0${userId}`;

const NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** RFC 6265 5.1.4 default-path of a request path. */
function defaultPath(requestPath: string): string {
  const p = requestPath.split('?')[0];
  if (!p.startsWith('/')) return '/';
  const i = p.lastIndexOf('/');
  return i <= 0 ? '/' : p.slice(0, i);
}

/** RFC 6265 5.1.4 path-match. */
function pathMatch(requestPath: string, cookiePath: string): boolean {
  const p = requestPath.split('?')[0] || '/';
  if (p === cookiePath) return true;
  if (!p.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || p[cookiePath.length] === '/';
}

/** One Set-Cookie value, or null when it is not one we keep. Pure. */
export function parseSetCookie(header: string, requestPath: string, now = Date.now()): JarCookie | null {
  const [pair, ...attrs] = header.split(';');
  const eq = pair.indexOf('=');
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  if (!NAME_RE.test(name) || /[\x00-\x1f\x7f;]/.test(value)) return null;
  if (name.length + value.length > MAX_COOKIE_BYTES) return null;
  let path: string | null = null;
  let expires: number | null = null;
  let maxAge: number | null = null;
  for (const a of attrs) {
    const i = a.indexOf('=');
    const key = (i < 0 ? a : a.slice(0, i)).trim().toLowerCase();
    const val = i < 0 ? '' : a.slice(i + 1).trim();
    if (key === 'path' && val.startsWith('/')) path = val;
    else if (key === 'expires') {
      const t = Date.parse(val);
      if (!Number.isNaN(t)) expires = t;
    } else if (key === 'max-age' && /^-?\d+$/.test(val)) maxAge = Number(val);
  }
  if (maxAge !== null) expires = maxAge <= 0 ? 0 : now + maxAge * 1000;
  return { name, value, path: path ?? defaultPath(requestPath), expires };
}

/** Keep the cookies an app response set. */
export function storeCookies(
  routeId: string,
  userId: string,
  setCookie: string[] | string | undefined,
  requestPath: string,
  now = Date.now(),
): void {
  if (!setCookie) return;
  const key = jarKey(routeId, userId);
  let jar = jars.get(key) ?? [];
  for (const h of [setCookie].flat()) {
    const c = parseSetCookie(h, requestPath, now);
    if (!c) continue;
    jar = jar.filter((x) => !(x.name === c.name && x.path === c.path));
    if (c.expires === null || c.expires > now) jar.push(c);
  }
  jar = jar.filter((c) => c.expires === null || c.expires > now);
  // Over the caps: the oldest go first.
  while (jar.length > MAX_COOKIES) jar.shift();
  while (jar.reduce((n, c) => n + c.name.length + c.value.length, 0) > MAX_JAR_BYTES) jar.shift();
  jars.delete(key);
  if (jar.length === 0) return;
  jars.set(key, jar);
  while (jars.size > MAX_JARS) jars.delete(jars.keys().next().value as string);
}

/** The Cookie header for a request to the app, or null. */
export function cookieHeader(routeId: string, userId: string, requestPath: string, now = Date.now()): string | null {
  const jar = jars.get(jarKey(routeId, userId));
  if (!jar) return null;
  const live = jar
    .filter((c) => (c.expires === null || c.expires > now) && pathMatch(requestPath, c.path))
    .sort((a, b) => b.path.length - a.path.length);
  return live.length ? live.map((c) => `${c.name}=${c.value}`).join('; ') : null;
}

export function clearJarsForRoute(routeId: string): void {
  for (const k of [...jars.keys()]) if (k.startsWith(`${routeId}\0`)) jars.delete(k);
}

export function clearJarsForUser(userId: string): void {
  for (const k of [...jars.keys()]) if (k.endsWith(`\0${userId}`)) jars.delete(k);
}

export function __resetJarsForTest(): void {
  jars.clear();
}
