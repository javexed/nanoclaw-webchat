/**
 * Webchat HTTP/WS authentication.
 *
 * Auth methods (any combination, controlled by env presence):
 *   - localhost                always passes when remote IP is loopback
 *   - bearer token             WEBCHAT_TOKEN set; matched constant-time
 *   - tailscale whois          IP looked up via `tailscale whois --json`
 *   - trusted-proxy header     WEBCHAT_TRUSTED_PROXY_IPS = "auto" | "*" | csv
 *   - OIDC                     a signed id token from the configured issuer
 *
 * Tailscale, the trusted proxy and OIDC are read from the environment on every
 * use: Admin → Sign-in edits them at runtime (signin-settings.ts writes .env
 * and this process's environment), so a change applies without a restart. The
 * bearer token is fixed at boot.
 *
 * Returns a v2-namespaced user id (`webchat:<...>`) plus a display name.
 * The first identity to authenticate gets auto-granted role='owner' when the
 * permissions module is installed; subsequent identities get no role until
 * granted (so admin endpoints will refuse them unless an owner explicitly
 * promotes them).
 *
 * If permissions isn't installed, authenticated callers are implicitly fully
 * privileged (the v2 command-gate degrades to allow-all without `user_roles`).
 */
import { type IncomingMessage } from 'http';
import { execFile } from 'child_process';
import net from 'net';
import {
  createPublicKey,
  timingSafeEqual,
  verify as verifySignature,
  type JsonWebKey as CryptoJsonWebKey,
  type KeyObject,
} from 'crypto';

import { audit } from '../../audit.js';
import { hasTable, getDb } from '../../db/connection.js';
import { log } from '../../log.js';
import { getUser, upsertUser } from '../../modules/permissions/db/users.js';
import { getBearerTokenDisabled, getPromoteFirstTailscaleOwner, setPromoteFirstTailscaleOwner } from './db.js';
import { ensureOwnerRoleOnFirstLogin, grantOwnerRole, isOwner } from './roles.js';
import { lookupSigninSession, resolveLinkedUserId, sessionTokenFromCookie } from './signins.js';
import { DEFAULT_PORT } from './server/constants.js';
import { serveRouting } from './tailscale-serve.js';

const WEBCHAT_TOKEN = process.env.WEBCHAT_TOKEN || '';
const tailscaleEnabled = (): boolean => process.env.WEBCHAT_TAILSCALE === 'true';
export const DEFAULT_PROXY_HEADER = 'x-forwarded-user';
// Bind host (see channels/webchat/index.ts — default 127.0.0.1). A loopback
// bind means the server is reachable only from this machine, so the localhost
// auto-owner is the whole security story: no token, no network exposure.
const WEBCHAT_HOST = (process.env.WEBCHAT_HOST || '127.0.0.1').trim();

/** Is the server bound to a loopback interface (single-machine reach)? */
function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === '' || h === 'localhost' || h === '::1' || h.startsWith('127.');
}

/**
 * Trusted proxy modes. The mode selects the IP GATE only — every mode reads
 * the same headers (platform pairs first, then TRUSTED_PROXY_HEADER), so
 * tightening the gate never changes which proxies can be understood.
 *
 *   "auto" / "*"  — no IP gate. Identity is taken from whichever platform
 *                   header pair is present (Azure EasyAuth, Cloudflare
 *                   Access), else from TRUSTED_PROXY_HEADER. Headers are NOT
 *                   cryptographically verified — the EasyAuth blob is unsigned
 *                   base64 JSON the platform injects — so this is safe ONLY if
 *                   the server is reachable EXCLUSIVELY through the proxy.
 *                   A loopback bind, or a firewall, has to make that true.
 *   IP/CIDR list  — the hop must match (recommended). Same headers, but a
 *                   direct :PORT hit from any other address is refused before
 *                   any header is read.
 */
function proxyCfg(): { raw: string; header: string; trustAny: boolean; entries: string[] } {
  const raw = (process.env.WEBCHAT_TRUSTED_PROXY_IPS || '').trim();
  const trustAny = raw === 'auto' || raw === '*';
  return {
    raw,
    header: (process.env.WEBCHAT_TRUSTED_PROXY_HEADER || DEFAULT_PROXY_HEADER).trim().toLowerCase(),
    trustAny,
    entries: trustAny
      ? []
      : raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
  };
}
const proxyEnabled = (): boolean => proxyCfg().raw.length > 0;

/**
 * Cloudflare Access verification. Cf-Access-Jwt-Assertion is a JWT Cloudflare
 * signs for the application; with these set, the identity comes from that
 * verified token, never from the bare email header beside it:
 *
 *   WEBCHAT_CF_ACCESS_TEAM_DOMAIN  e.g. myteam.cloudflareaccess.com (the token's issuer)
 *   WEBCHAT_CF_ACCESS_AUD          the Access application's AUD tag
 *
 * Set, a verified assertion is the only identity the proxy path accepts (the
 * Azure pair and WEBCHAT_TRUSTED_PROXY_HEADER are ignored). Unset, the header
 * pair is trusted as before (network position only).
 */
export function cfAccessCfg(env: NodeJS.ProcessEnv = process.env): {
  enabled: boolean;
  issuer: string;
  audience: string;
  jwksUri: string;
} {
  const team = (env.WEBCHAT_CF_ACCESS_TEAM_DOMAIN || '')
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '');
  const audience = (env.WEBCHAT_CF_ACCESS_AUD || '').trim();
  const issuer = team ? `https://${team}` : '';
  return {
    enabled: Boolean(team && audience),
    issuer,
    audience,
    jwksUri: issuer ? `${issuer}/cdn-cgi/access/certs` : '',
  };
}

/** A Cloudflare Access assertion's email, or null when it does not verify. */
async function verifyCfAccess(assertion: string, headerEmail: string, remoteIp: string): Promise<string | null> {
  const r = await verifyJwt(assertion, cfAccessCfg());
  if (!r.ok) {
    warnOidcFallThrough(remoteIp, r);
    return null;
  }
  const email = typeof r.claims.email === 'string' ? r.claims.email : '';
  // The header must name the person the token does: a mismatch is a forged or
  // mis-routed header, and neither may pick the identity.
  if (!email || email.toLowerCase() !== headerEmail.toLowerCase()) return null;
  return email;
}

const PLATFORM_HEADERS: Array<{ identity: string; verify: string; name: string }> = [
  // Azure App Service EasyAuth — x-ms-client-principal is a signed blob the platform injects.
  { identity: 'x-ms-client-principal-name', verify: 'x-ms-client-principal', name: 'Azure EasyAuth' },
  // Cloudflare Access — Cf-Access-Jwt-Assertion accompanies the email header.
  { identity: 'cf-access-authenticated-user-email', verify: 'cf-access-jwt-assertion', name: 'Cloudflare Access' },
];

/**
 * OIDC: a signed id token from the configured issuer — Microsoft Entra ID or any
 * other OpenID Connect provider (Okta, Google, Keycloak, Authentik …).
 *
 * Tokens arrive three ways: the web app's own sign-in (oidc-login.ts), a
 * Bearer from a non-browser client (a script or CLI), and App Service
 * EasyAuth's x-ms-token-aad-id-token. Verifying the token is strictly better
 * than trusting EasyAuth's sibling x-ms-client-principal-name header: that is
 * unsigned base64, protected only by network position.
 *
 * Settings (signin-settings.ts writes them; read on every use):
 *   WEBCHAT_OIDC_PROVIDER       microsoft | other (default: microsoft when the
 *                               issuer is login.microsoftonline.com)
 *   WEBCHAT_OIDC_NAME           the provider's name on the login button (other)
 *   WEBCHAT_OIDC_ISSUER         exactly the `iss` its tokens carry
 *   WEBCHAT_OIDC_AUDIENCE       the client id
 *   WEBCHAT_OIDC_JWKS_URI       signing keys (from discovery; derived for Microsoft)
 *   WEBCHAT_OIDC_AUTHORIZE_URL  / WEBCHAT_OIDC_TOKEN_URL   the sign-in flow's
 *                               endpoints (from discovery; derived for Microsoft)
 *
 * No dependency: node:crypto verifies RS256 and ES256 straight from a JWK.
 */
const MS_ISSUER = /^https:\/\/login\.microsoftonline\.com\/([^/]+)\/v2\.0\/?$/;

export type OidcProvider = 'microsoft' | 'other';

export interface OidcConfig {
  provider: OidcProvider;
  name: string;
  issuer: string;
  audience: string;
  jwksUri: string;
  authorizeUrl: string;
  tokenUrl: string;
  /** client_secret_basic instead of client_secret_post at the token endpoint. */
  tokenAuthBasic: boolean;
  enabled: boolean;
  loginFlag: string;
}

export function oidcCfg(env: NodeJS.ProcessEnv = process.env): OidcConfig {
  const v = (k: string) => (env[k] || '').trim();
  const issuer = v('WEBCHAT_OIDC_ISSUER');
  const audience = v('WEBCHAT_OIDC_AUDIENCE');
  const ms = MS_ISSUER.test(issuer);
  const provider: OidcProvider =
    v('WEBCHAT_OIDC_PROVIDER') === 'other'
      ? 'other'
      : v('WEBCHAT_OIDC_PROVIDER') === 'microsoft' || ms
        ? 'microsoft'
        : 'other';
  // Microsoft's endpoints follow from the issuer; installs set up before discovery
  // was stored have only the issuer, and keep working.
  const msBase = ms ? issuer.replace(/\/v2\.0\/?$/, '') : '';
  const jwksUri = v('WEBCHAT_OIDC_JWKS_URI') || (ms ? `${msBase}/discovery/v2.0/keys` : '');
  return {
    provider,
    name: provider === 'microsoft' ? 'Microsoft' : v('WEBCHAT_OIDC_NAME') || 'SSO',
    issuer,
    audience,
    jwksUri,
    authorizeUrl: v('WEBCHAT_OIDC_AUTHORIZE_URL') || (ms ? `${msBase}/oauth2/v2.0/authorize` : ''),
    tokenUrl: v('WEBCHAT_OIDC_TOKEN_URL') || (ms ? `${msBase}/oauth2/v2.0/token` : ''),
    tokenAuthBasic: v('WEBCHAT_OIDC_TOKEN_AUTH') === 'basic',
    enabled: Boolean(issuer && audience && jwksUri),
    loginFlag: v('WEBCHAT_OIDC_LOGIN').toLowerCase(),
  };
}

/** The OIDC settings, for the sign-in flow (oidc-login.ts). */
export function oidcSettings(): OidcConfig {
  return oidcCfg();
}

/** The web app's own sign-in button: OIDC with a sign-in flow, unless WEBCHAT_OIDC_LOGIN=false. */
export function oidcLoginEnabled(): boolean {
  const c = oidcCfg();
  return c.enabled && Boolean(c.authorizeUrl && c.tokenUrl) && c.loginFlag !== 'false';
}

const JWT_SHAPE = /^[\w-]+\.[\w-]+\.[\w-]+$/;
// Id tokens live ~1h; allow for modest clock drift either way.
const CLOCK_SKEW_S = 120;
const JWKS_TTL_MS = 3_600_000;
// Every fetch (TTL refresh or unknown-kid refetch) is rate-limited on the last
// ATTEMPT, not the last success: during a JWKS outage, or under a stream of
// forged kids, that costs one outbound request per window instead of one per
// request. Rotation still lands within one window without a restart.
const JWKS_MIN_REFETCH_MS = 60_000;

/** A signing key and the one algorithm it may verify: a token's `alg` must match its key. */
interface SigningKey {
  key: KeyObject;
  alg: 'RS256' | 'ES256';
}
/**
 * One key set per source URI (the OIDC provider's, Cloudflare Access's). A
 * different tenant or team is a different URI, so its keys never serve another.
 */
interface JwksState {
  keys: Map<string, SigningKey> | null;
  fetchedAt: number; // last SUCCESS — drives TTL staleness; stale keys keep serving through an outage
  lastAttemptAt: number; // last ATTEMPT — drives the rate limit
  inFlight: Promise<void> | null;
}
const jwksStates = new Map<string, JwksState>();
function jwksState(uri: string): JwksState {
  let st = jwksStates.get(uri);
  if (!st) {
    // Settings can change the URI at runtime; a handful of stale entries is fine, an unbounded map is not.
    if (jwksStates.size >= 8) jwksStates.clear();
    st = { keys: null, fetchedAt: 0, lastAttemptAt: 0, inFlight: null };
    jwksStates.set(uri, st);
  }
  return st;
}

async function fetchJwks(uri: string): Promise<void> {
  const st = jwksState(uri);
  if (st.inFlight) return st.inFlight;
  st.lastAttemptAt = Date.now();
  st.inFlight = (async () => {
    try {
      const res = await fetch(uri, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`JWKS HTTP ${res.status}`);
      const body = (await res.json()) as { keys?: Array<Record<string, unknown>> };
      const next = new Map<string, SigningKey>();
      for (const jwk of body.keys ?? []) {
        const kid = typeof jwk.kid === 'string' ? jwk.kid : null;
        if (!kid || (jwk.use !== undefined && jwk.use !== 'sig')) continue;
        const alg = jwk.kty === 'RSA' ? 'RS256' : jwk.kty === 'EC' && jwk.crv === 'P-256' ? 'ES256' : null;
        if (!alg) continue;
        try {
          next.set(kid, { key: createPublicKey({ key: jwk as unknown as CryptoJsonWebKey, format: 'jwk' }), alg });
        } catch {
          /* a key we cannot import is not a reason to drop the rest */
        }
      }
      if (next.size > 0) {
        st.keys = next;
        st.fetchedAt = Date.now();
        log.info('Webchat OIDC: JWKS loaded', { keys: next.size });
      }
    } catch (err) {
      log.warn('Webchat OIDC: JWKS fetch failed', { err, uri });
    } finally {
      st.inFlight = null;
    }
  })();
  return st.inFlight;
}

async function jwksKey(uri: string, kid: string): Promise<SigningKey | null> {
  const st = jwksState(uri);
  const mayFetch = (): boolean => Date.now() - st.lastAttemptAt > JWKS_MIN_REFETCH_MS;
  const stale = !st.keys || Date.now() - st.fetchedAt > JWKS_TTL_MS;
  if (stale && mayFetch()) await fetchJwks(uri);
  const hit = st.keys?.get(kid);
  if (hit) return hit;
  // Unknown kid — the provider rotated, or a forgery. One refetch if the window allows;
  // a refresh that just ran (and missed) has closed it, so this is never two
  // outbound calls for one request.
  if (mayFetch()) {
    await fetchJwks(uri);
    return st.keys?.get(kid) ?? null;
  }
  return null;
}

export interface OidcIdentity {
  identity: string;
  displayName: string;
}

/**
 * Why a token was refused. Logged on fall-through so a stale EasyAuth token
 * store ("expired", days) reads differently from a rotated signing key
 * ("unknown-kid") or a misconfigured registration ("audience"/"issuer").
 * Never accompanied by the token or its claims — only the verdict, and for an
 * expiry, how long ago.
 */
export type OidcFailure =
  | 'disabled'
  | 'malformed'
  | 'alg'
  | 'unknown-kid'
  | 'bad-signature'
  | 'expired'
  | 'not-yet-valid'
  | 'issuer'
  | 'audience'
  | 'nonce'
  | 'azp'
  | 'no-identity';

export type OidcResult =
  { ok: true; identity: OidcIdentity } | { ok: false; reason: OidcFailure; expiredForS?: number };

/**
 * Verify signature + iss/aud/exp/nbf, and say WHY when it fails. `nonce`, when
 * given, must match the token's own: the sign-in flow mints one per attempt, so
 * an id token issued for some other attempt cannot be replayed into this one.
 */
export async function verifyOidcTokenDetailed(token: string, opts: { nonce?: string } = {}): Promise<OidcResult> {
  const cfg = oidcCfg();
  if (!cfg.enabled) return { ok: false, reason: 'disabled' };
  const v = await verifyJwt(token, cfg);
  if (!v.ok) return v;
  const claims = v.claims;
  if (opts.nonce !== undefined && claims.nonce !== opts.nonce) return { ok: false, reason: 'nonce' };
  // The app the token was issued TO. An id token names this app in `aud`
  // only; an access token also carries the requesting client (`azp`, or
  // `appid` in Entra v1). A token another client obtained for this audience
  // is not a sign-in to this app.
  if (appPathsOn() && !authorizedParty(claims, cfg.audience)) return { ok: false, reason: 'azp' };

  const identity = oidcIdentityClaim(cfg.provider, claims);
  if (!identity) return { ok: false, reason: 'no-identity' };
  const name = typeof claims.name === 'string' && claims.name ? claims.name : identity;
  return { ok: true, identity: { identity, displayName: name } };
}

/**
 * `azp` / `appid`, when the token has them, must name this app (the client id,
 * WEBCHAT_OIDC_AUDIENCE) or one of WEBCHAT_OIDC_ALLOWED_CLIENTS. Pure.
 */
export function authorizedParty(
  claims: Record<string, unknown>,
  audience: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const allowed = new Set(
    [audience, ...(env.WEBCHAT_OIDC_ALLOWED_CLIENTS ?? '').split(',')].map((x) => x.trim()).filter(Boolean),
  );
  for (const k of ['azp', 'appid']) {
    const v = claims[k];
    if (v === undefined) continue;
    if (typeof v !== 'string' || !allowed.has(v)) return false;
  }
  return true;
}

export type JwtResult = { ok: true; claims: Record<string, unknown> } | Extract<OidcResult, { ok: false }>;

/**
 * Signature (RS256/ES256 pinned to the key's type) plus exp/nbf/iss/aud, against
 * the key set at `jwksUri`. Shared by OIDC sign-in and Cloudflare Access.
 */
export async function verifyJwt(
  token: string,
  cfg: { issuer: string; audience: string; jwksUri: string },
): Promise<JwtResult> {
  if (!JWT_SHAPE.test(token)) return { ok: false, reason: 'malformed' };
  const [h, p, sig] = token.split('.');
  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(h, 'base64url').toString()) as Record<string, unknown>;
    claims = JSON.parse(Buffer.from(p, 'base64url').toString()) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: 'malformed' };
  }

  // Pin the algorithm. Honouring whatever `alg` says is the classic JWT hole:
  // 'none' skips verification entirely, and HS256 lets an attacker sign with
  // the PUBLIC key as the HMAC secret. RS256 or ES256 only, and only with a key
  // of that type.
  if ((header.alg !== 'RS256' && header.alg !== 'ES256') || typeof header.kid !== 'string')
    return { ok: false, reason: 'alg' };
  const key = await jwksKey(cfg.jwksUri, header.kid);
  if (!key) return { ok: false, reason: 'unknown-kid' };
  if (key.alg !== header.alg) return { ok: false, reason: 'alg' };
  const signed = Buffer.from(`${h}.${p}`);
  const signature = Buffer.from(sig, 'base64url');
  const good =
    key.alg === 'RS256'
      ? verifySignature('sha256', signed, key.key, signature)
      : verifySignature('sha256', signed, { key: key.key, dsaEncoding: 'ieee-p1363' }, signature);
  if (!good) return { ok: false, reason: 'bad-signature' };

  const now = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number' || claims.exp <= now - CLOCK_SKEW_S) {
    return { ok: false, reason: 'expired', expiredForS: typeof claims.exp === 'number' ? now - claims.exp : undefined };
  }
  if (typeof claims.nbf === 'number' && claims.nbf > now + CLOCK_SKEW_S) return { ok: false, reason: 'not-yet-valid' };
  if (claims.iss !== cfg.issuer) return { ok: false, reason: 'issuer' };
  const aud = claims.aud;
  const audOk = Array.isArray(aud) ? aud.includes(cfg.audience) : aud === cfg.audience;
  if (!audOk) return { ok: false, reason: 'audience' };
  return { ok: true, claims };
}

/**
 * Who the token names. Entra: its sign-in name (preferred_username, upn), as
 * before. Any other provider: the email, and only when the provider says it is
 * verified — preferred_username there is often a free-form, user-chosen handle,
 * and an unverified email is anyone's to claim. Ids are webchat:<email>, the
 * same shape a trusted proxy's email header produces, so one person is one user.
 */
export function oidcIdentityClaim(provider: OidcProvider, claims: Record<string, unknown>): string | null {
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  if (provider === 'microsoft') return str(claims.preferred_username) ?? str(claims.upn) ?? str(claims.email);
  const verified = claims.email_verified === true || claims.email_verified === 'true';
  return verified ? str(claims.email) : null;
}

// A stale token is re-sent on EVERY request. One line per (source ip, reason)
// per minute, carrying the count it swallowed, keeps the signal without the flood.
const OIDC_WARN_WINDOW_MS = 60_000;
const oidcWarnState = new Map<string, { at: number; suppressed: number }>();
function warnOidcFallThrough(remoteIp: string, r: Extract<OidcResult, { ok: false }>): void {
  const key = `${remoteIp}|${r.reason}`;
  const now = Date.now();
  const prev = oidcWarnState.get(key);
  if (prev && now - prev.at < OIDC_WARN_WINDOW_MS) {
    prev.suppressed += 1;
    return;
  }
  if (oidcWarnState.size > 1000) oidcWarnState.clear();
  log.warn('Webchat OIDC: token present but not verifiable — falling through', {
    remoteIp,
    reason: r.reason,
    ...(r.expiredForS !== undefined ? { expiredForS: r.expiredForS } : {}),
    suppressedRepeats: prev?.suppressed ?? 0,
  });
  oidcWarnState.set(key, { at: now, suppressed: 0 });
}

export interface AuthResult {
  ok: true;
  userId: string;
  displayName: string;
  source: 'localhost' | 'bearer' | 'tailscale' | 'proxy-header' | 'oidc';
  /**
   * The identity that actually signed in, when a link maps it to a different
   * account (signins.ts). userId is the account; this is the sign-in.
   */
  signedInAs?: string;
  /** The request carried a "Sign in with Microsoft" session cookie that authenticated it. */
  viaSession?: boolean;
  /**
   * Set when a signed token WAS presented but had expired, and a weaker method
   * carried the request instead. EasyAuth keeps forwarding the id token it
   * stored at sign-in for the life of the session cookie, so an hour after
   * sign-in every request arrives with a dead token and silently degrades to
   * header trust. The HTTP layer surfaces this as `X-Webchat-Auth-Hint:
   * token-stale` so the client can call /.auth/refresh and get back onto the
   * verified path. Never a refusal — availability is the fallback's job.
   */
  hint?: 'token-stale';
}

export interface AuthFailure {
  ok: false;
  reason: string;
  /** A signed token was presented but had expired (see AuthResult.hint). */
  hint?: 'token-stale';
}

/**
 * Auth events, deduplicated: authenticateRequest runs on EVERY request, and
 * raw emission would turn the audit log into an access log. Recorded are
 * TRANSITIONS — the first time an identity shows up over a given source+ip
 * since boot (e.g. which identity consumed the fresh-install owner grant, and
 * from where) — and refusals.
 */
const auditedSessions = new Set<string>();
const auditedDenials = new Map<string, number>();

export async function authenticateRequest(req: IncomingMessage): Promise<AuthResult | AuthFailure> {
  const result = await authenticate(req);
  const remoteIp = (req.socket.remoteAddress ?? '127.0.0.1').replace(/^::ffff:/, '');
  if (result.ok) {
    const key = `${result.userId}|${result.source}|${remoteIp}`;
    if (!auditedSessions.has(key)) {
      auditedSessions.add(key);
      audit({
        type: 'auth.session',
        actor: `human:${result.userId}`,
        effect: 'allow',
        detail: { source: result.source, ip: remoteIp },
      });
    }
  } else {
    // Refusals are the interesting half, but a scanner hammering an exposed
    // port must not be able to grow the file unboundedly — one line per ip
    // per minute is enough to see the attempt and its persistence.
    const last = auditedDenials.get(remoteIp) ?? 0;
    if (Date.now() - last > 60_000) {
      auditedDenials.set(remoteIp, Date.now());
      audit({ type: 'auth.denied', effect: 'deny', detail: { ip: remoteIp } });
    }
  }
  return result;
}

async function authenticate(req: IncomingMessage): Promise<AuthResult | AuthFailure> {
  const remoteIp = (req.socket.remoteAddress ?? '127.0.0.1').replace(/^::ffff:/, '');
  // Carried from the OIDC branch onto whatever weaker method authenticates
  // afterwards — see AuthResult.hint.
  let hint: AuthResult['hint'];
  const withHint = (r: AuthResult): AuthResult => (hint ? { ...r, hint } : r);

  // 1. Bearer token from Authorization header or WebSocket subprotocol.
  //    PWA passes via `Sec-WebSocket-Protocol: bearer.<token>` so the secret
  //    stays out of URLs (and therefore out of proxy access logs).
  const providedToken = extractBearer(req);
  if ((await bearerActive()) && providedToken && safeEqual(providedToken, WEBCHAT_TOKEN)) {
    return finalize({ source: 'bearer', userId: 'webchat:owner', displayName: 'operator' });
  }

  // 1b. OIDC — a signed id token, verified against the issuer's JWKS.
  //     Ordered ahead of the proxy header deliberately: this is the only
  //     branch that proves WHO the caller is rather than where they are.
  //
  //     Two sources. EasyAuth forwards the browser's id token in
  //     x-ms-token-aad-id-token when its token store is on; a non-browser
  //     client (a script or CLI) would present its own token as
  //     a Bearer. Same verification either way.
  //
  //     A token that fails verification FALLS THROUGH rather than refusing:
  //     EasyAuth's stored id token can lapse between refreshes, and a browser
  //     the platform already authenticated must not be locked out. Falling
  //     through grants nothing: the methods below apply their own gates, so a
  //     forged token cannot manufacture reach it does not already have.
  if (oidcCfg().enabled) {
    const rawId = req.headers['x-ms-token-aad-id-token'];
    const headerToken = Array.isArray(rawId) ? rawId[0] : rawId;
    const presented = providedToken && JWT_SHAPE.test(providedToken) ? providedToken : headerToken;
    if (typeof presented === 'string' && presented) {
      const result = await verifyOidcTokenDetailed(presented);
      if (result.ok) {
        return finalize({
          source: 'oidc',
          userId: `webchat:${normalizeId(result.identity.identity)}`,
          displayName: result.identity.displayName,
        });
      }
      warnOidcFallThrough(remoteIp, result);
      if (result.reason === 'expired') hint = 'token-stale';
    }
  }

  // 1c. A browser session started by the web app's OIDC sign-in (oidc-login.ts),
  //     carried in an HttpOnly, SameSite=Lax cookie. Honoured only while OIDC
  //     is configured, so turning it off ends every session. A
  //     WebSocket upgrade must come from this same origin: Lax already keeps the
  //     cookie off cross-site upgrades, and checking Origin does not rely on
  //     every browser agreeing about that.
  const sessionToken = oidcCfg().enabled ? sessionTokenFromCookie(req.headers.cookie) : null;
  if (sessionToken && !(req.headers.upgrade && !sameOriginRequest(req))) {
    const session = await lookupSigninSession(sessionToken).catch(() => null);
    if (session) {
      const r = await finalize({ source: 'oidc', userId: session.userId, displayName: session.displayName });
      return withHint({ ...r, viaSession: true });
    }
  }

  // 2. Trusted proxy header — proxy is the auth authority.
  const proxy = await authenticateTrustedProxy(req, remoteIp);
  if (proxy) {
    return withHint(
      await finalize({
        source: 'proxy-header',
        userId: `webchat:${normalizeId(proxy.identity)}`,
        displayName: proxy.identity,
      }),
    );
  }

  // 3. Tailscale identity.
  if (tailscaleEnabled()) {
    // 3a. Tailscale Serve (HTTPS front). `tailscale serve` terminates TLS on
    //     the *.ts.net name and forwards to loopback, injecting
    //     Tailscale-User-Login. The header is believed only on a connection
    //     that arrived on the dedicated Serve listener (see serveLoginOf), so
    //     no other loopback forwarder can assert it. Minting the SAME
    //     `webchat:tailscale:<login>` id that whois produces keeps identity
    //     continuous across the http-tailnet → https-serve switch, so an owner
    //     claimed over http stays owner over https.
    const serveLogin = await serveLoginOf(req, remoteIp);
    if (serveLogin) {
      return withHint(
        await finalize({
          source: 'tailscale',
          userId: `webchat:tailscale:${normalizeId(serveLogin)}`,
          displayName: serveLogin,
        }),
      );
    }
    // 3b. Direct tailnet connection — whois the peer's tailnet IP.
    const tsUser = await tailscaleWhois(remoteIp);
    if (tsUser) {
      return finalize({
        source: 'tailscale',
        userId: `webchat:tailscale:${normalizeId(tsUser)}`,
        displayName: tsUser,
      });
    }
  }

  // 4. Localhost auto-pass — last resort, ONLY when no explicit auth method
  //    is configured. If the operator has set up bearer / tailscale / proxy
  //    auth, we must NOT trust loopback unconditionally: a fronting reverse
  //    proxy (Tailscale Serve, nginx, Caddy, oauth2-proxy, ...) terminates
  //    the public hostname and forwards to 127.0.0.1, so unauthenticated
  //    tailnet/internet traffic would otherwise bypass auth and be granted
  //    owner. With explicit auth configured, the proxy must surface the
  //    upstream identity via headers / token / tailscale whois.
  //
  //    Even then, only a request that came straight from a browser on this
  //    machine: one carrying forwarding headers was relayed by something on
  //    loopback (a Cloudflare tunnel, a reverse proxy, Tailscale Serve), and
  //    its visitor is not the person at this keyboard. Neither is anything
  //    that arrived on the Serve listener.
  if (isLocalhost(remoteIp) && !arrivedOnServeListener(req) && !relayedRequest(req) && !(await hasExplicitAuth())) {
    const localUser = process.env.USER || process.env.USERNAME || 'user';
    return finalize({ source: 'localhost', userId: 'webchat:local-owner', displayName: localUser });
  }

  return { ok: false, reason: 'Unauthorized', ...(hint ? { hint } : {}) };
}

/** True when the configured network mode requires at least one explicit auth method. */
export function requiresExplicitAuth(host: string): boolean {
  return host !== '127.0.0.1' && host !== 'localhost' && host !== '::1';
}

/**
 * Whether the bearer token is currently a usable auth method: configured AND not
 * retired by the owner. Once an alternative method (Tailscale/SSO) is live the
 * owner can disable the bearer token from Settings — auth.ts then ignores
 * WEBCHAT_TOKEN even though its value still sits in .env (see the bearer_token_
 * disabled flag / moduleWebchatBearerAuth).
 */
async function bearerActive(): Promise<boolean> {
  return Boolean(WEBCHAT_TOKEN) && !(await getBearerTokenDisabled());
}

export type SigninMethod = 'token' | 'tailscale' | 'proxy' | 'oidc';

/** Which methods can sign someone in right now (Tailscale only while its daemon is up). */
export async function usableMethods(): Promise<Record<SigninMethod, boolean>> {
  return {
    token: await bearerActive(),
    tailscale: tailscaleEnabled() && tailscaleHealthy === true,
    proxy: proxyEnabled(),
    oidc: oidcCfg().enabled,
  };
}

/** The method a request authenticated through; null for the localhost owner. */
export function methodOfSource(source: AuthResult['source']): SigninMethod | null {
  return source === 'bearer'
    ? 'token'
    : source === 'proxy-header'
      ? 'proxy'
      : source === 'tailscale' || source === 'oidc'
        ? source
        : null;
}

/** True when at least one non-localhost auth method is currently usable. */
export async function hasExplicitAuth(): Promise<boolean> {
  // OIDC counts: configuring it alone is a complete auth method, and omitting
  // it here would leave the loopback auto-pass armed on an OIDC-only install.
  return (await bearerActive()) || tailscaleEnabled() || proxyEnabled() || oidcCfg().enabled;
}

// ── Tailscale health probe ──
// `tailscale status --json` succeeds only when the binary is on PATH AND the
// daemon is logged into a tailnet, so one probe covers both failure modes. Not
// cached for the process lifetime: Tailscale may be added after boot, so stale
// reads re-probe in the background (refreshTailscaleHealth) and never block.
//
//   null  → not probed yet (probe runs during startWebchatServer)
//   true  → `tailscale status` succeeded → server can do whois
//   false → ENOENT, non-zero exit, or timeout → log already emitted
let tailscaleHealthy: boolean | null = null;
let tailscaleProbedAt = 0;
let tailscaleProbeInFlight: Promise<void> | null = null;
// Re-probe cadence: eager while we haven't seen tailscale yet (the "added
// later" case, where the operator is waiting for it to register), lazier once
// it's up (a keepalive that also catches tailscaled going away).
const TS_PROBE_INTERVAL_DOWN_MS = 10_000;
const TS_PROBE_INTERVAL_UP_MS = 60_000;

/** Outcome of one `tailscale status` attempt. Injectable so the state machine
 *  around it is unit-testable without a real daemon (mirrors tailscale-serve). */
export interface TailscaleProbeResult {
  ok: boolean;
  /** binary absent (ENOENT) — the expected "added later" case, not a fault. */
  notInstalled: boolean;
}
export type TailscaleProbeRunner = () => Promise<TailscaleProbeResult>;

const defaultProbeRunner: TailscaleProbeRunner = () =>
  new Promise((resolve) => {
    execFile('tailscale', ['status', '--json'], { timeout: 5000 }, (err) => {
      resolve({ ok: !err, notInstalled: !!err && (err as NodeJS.ErrnoException).code === 'ENOENT' });
    });
  });

/**
 * Is a re-probe due? Pure so the cadence logic is tested without timers or a
 * daemon: eager interval while down/unknown, lazy interval once up.
 */
export function tailscaleReprobeDue(healthy: boolean | null, probedAt: number, now: number): boolean {
  const interval = healthy === true ? TS_PROBE_INTERVAL_UP_MS : TS_PROBE_INTERVAL_DOWN_MS;
  return now - probedAt >= interval;
}

export async function probeTailscaleHealth(run: TailscaleProbeRunner = defaultProbeRunner): Promise<void> {
  // Probe UNCONDITIONALLY: `tailscaleHealthy` is a host-presence fact the wizard
  // needs in order to OFFER tailnet auth, so it cannot depend on that auth being
  // enabled. Concurrent callers collapse onto one in-flight probe.
  if (tailscaleProbeInFlight) return tailscaleProbeInFlight;
  const wasHealthy = tailscaleHealthy;
  tailscaleProbeInFlight = (async () => {
    const { ok, notInstalled } = await run();
    if (!ok) {
      // Log only on a state change AND only when tailscale is the configured
      // auth method — a localhost/bearer install shouldn't warn just because it
      // has no tailscale. Detection still records the false either way.
      if (wasHealthy !== false && tailscaleEnabled()) {
        if (notInstalled) {
          // Not an error: Tailscale auth may be enabled before Tailscale is
          // added; until then bearer / proxy carry access.
          log.info(
            'Webchat: WEBCHAT_TAILSCALE=true but `tailscale` is not installed yet — ' +
              'tailnet sign-in becomes available once you add Tailscale; bearer/proxy auth works meanwhile.',
          );
        } else {
          log.warn('Webchat: `tailscale status` probe failed — tailscaled may not be running or logged in');
        }
      }
      tailscaleHealthy = false;
    } else {
      if (wasHealthy !== true) log.info('Webchat: tailscale detected on host');
      tailscaleHealthy = true;
    }
    tailscaleProbedAt = Date.now();
    tailscaleProbeInFlight = null;
  })();
  return tailscaleProbeInFlight;
}

/**
 * Fire a background re-probe if the cached health is stale, so the coarse flag
 * the login screen / wizard reads tracks reality without a restart. Non-blocking
 * by design: the current read returns the cached value and the refreshed one
 * lands for the next poll — the UI already polls these endpoints. No-op while
 * a probe is running or the cached value is fresh.
 */
export function refreshTailscaleHealth(): void {
  // Runs regardless of TAILSCALE_ENABLED so host-presence detection works during
  // setup (see probeTailscaleHealth). Still lazy: only when a read makes it due.
  if (tailscaleProbeInFlight) return;
  if (!tailscaleReprobeDue(tailscaleHealthy, tailscaleProbedAt, Date.now())) return;
  void probeTailscaleHealth();
}

/**
 * Non-sensitive auth info for the PWA's login screen so it can tailor the
 * message ("enter your token" vs "Tailscale on this device" vs "ask whoever
 * set this up"). Exposes which methods are configured and a coarse health
 * flag for tailscale on the server. Does NOT reveal tokens, IPs, or details
 * about the failure reason — that goes to the server log only.
 *
 * Safe to expose pre-auth: anyone hitting the URL can already infer which
 * methods exist from the deployment shape (tailnet hostname, presence of a
 * fronting proxy, etc.).
 */
export async function getAuthInfo(): Promise<{
  methods: { bearer: boolean; tailscale: boolean; proxy: boolean; oidc: boolean; oidcLogin: boolean };
  /** The provider's name, for the login button ("Sign in with Okta"). */
  oidcName: string;
  tailscaleHealthy: boolean;
}> {
  refreshTailscaleHealth(); // background re-probe if stale; returns cached value now
  const oidc = oidcCfg();
  return {
    methods: {
      bearer: await bearerActive(),
      tailscale: tailscaleEnabled(),
      proxy: proxyEnabled(),
      oidc: oidc.enabled,
      oidcLogin: oidcLoginEnabled(),
    },
    oidcName: oidc.name,
    // Pre-auth login hint: only advertise tailscale health when it's actually an
    // enabled auth method here. Raw host-presence (probe result) is exposed to
    // the owner via getAuthManagementInfo, not to unauthenticated callers.
    tailscaleHealthy: tailscaleEnabled() && tailscaleHealthy === true,
  };
}

/**
 * Owner-only auth-management view for Settings: which methods exist, whether the
 * bearer token is currently honored, and whether it's safe to retire it. The
 * bearer token may only be disabled when an alternative method is actually
 * usable (Tailscale up, or a trusted-proxy/SSO method configured) so turning it
 * off can never lock everyone out. Unlike getAuthInfo this is gated behind auth.
 */
export async function getAuthManagementInfo(): Promise<{
  bearerConfigured: boolean;
  bearerActive: boolean;
  tailscale: { enabled: boolean; healthy: boolean };
  proxy: boolean;
  /** Id tokens from the configured OIDC issuer are verified here. */
  oidc: boolean;
  loopback: boolean;
  hasAlternativeAuth: boolean;
  canDisableBearer: boolean;
  canEnableBearer: boolean;
}> {
  refreshTailscaleHealth(); // background re-probe if stale; returns cached value now
  const proxy = proxyEnabled();
  const tailscaleUsable = tailscaleEnabled() && tailscaleHealthy === true;
  // A verified OIDC token is a complete method on its own (see hasExplicitAuth).
  const hasAlternativeAuth = tailscaleUsable || proxy || oidcCfg().enabled;
  const active = await bearerActive();
  return {
    bearerConfigured: Boolean(WEBCHAT_TOKEN),
    bearerActive: active,
    tailscale: { enabled: tailscaleEnabled(), healthy: tailscaleHealthy === true },
    proxy,
    oidc: oidcCfg().enabled,
    // Bound to loopback → "Localhost only" mode: single-machine, auto-owner.
    loopback: isLoopbackHost(WEBCHAT_HOST),
    hasAlternativeAuth,
    // Can retire the token only while it's live AND something else can auth.
    canDisableBearer: active && hasAlternativeAuth,
    // Can bring it back whenever it's configured but currently inert.
    canEnableBearer: Boolean(WEBCHAT_TOKEN) && !active,
  };
}

/**
 * Minimum bearer-token length. Operators sometimes pick a short or memorable
 * value; combined with no rate-limiting (deferred to an upstream module),
 * that's brute-forceable. 24 chars matches the entropy of a base64-encoded
 * 16-byte secret, the floor for an "actually random" token.
 */
const MIN_BEARER_TOKEN_LENGTH = 24;

/**
 * Refuse to start with a too-short bearer token. Called from the server boot
 * gate so misconfigurations fail loudly rather than silently weakening auth.
 */
export function assertBearerTokenStrength(): void {
  if (WEBCHAT_TOKEN && WEBCHAT_TOKEN.length < MIN_BEARER_TOKEN_LENGTH) {
    throw new Error(
      `Webchat refusing to start: WEBCHAT_TOKEN is ${WEBCHAT_TOKEN.length} chars, ` +
        `must be at least ${MIN_BEARER_TOKEN_LENGTH}. Generate one with: ` +
        `python3 -c "import secrets; print(secrets.token_urlsafe(32))"`,
    );
  }
}

/**
 * The request came through the configured trusted proxy. Its Host is the
 * proxy's own public name, and the proxy is where identity is decided.
 */
export function viaTrustedProxy(req: IncomingMessage): boolean {
  const cfg = proxyCfg();
  if (!cfg.raw) return false;
  if (cfg.trustAny) return true;
  return isTrustedProxyIp((req.socket.remoteAddress ?? '').replace(/^::ffff:/, ''), cfg.entries);
}

/** Emit a startup warning if "auto" proxy mode is on — headers aren't verified. */
export function warnIfAutoProxyTrust(): void {
  if (appPathsOn() && unsignedProxyTrust() && proxyCfg().raw) {
    log.warn(
      'Webchat: WEBCHAT_TRUSTED_PROXY_UNSIGNED=1 — unsigned identity headers from the trusted proxy are believed. ' +
        'Never combine this with excluding /apps/* from the front door sign-in (EasyAuth excludedPaths).',
    );
  }
  if (appPathsOn() && !unsignedProxyTrust() && proxyCfg().raw && !oidcCfg().enabled && !cfAccessCfg().enabled)
    log.warn(
      'Webchat: with WEBCHAT_APP_PATHS=1 the trusted proxy’s unsigned identity headers are not believed, and no signed ' +
        'sign-in (OIDC, Cloudflare Access) is set up: people signed in by the proxy are refused. Set one up, or set ' +
        'WEBCHAT_TRUSTED_PROXY_UNSIGNED=1 if the proxy signs in every path, /apps/* included.',
    );
  if (proxyCfg().raw !== 'auto') return;
  if (cfAccessCfg().enabled) {
    log.warn(
      'Webchat: WEBCHAT_TRUSTED_PROXY_IPS=auto with Cloudflare Access verification — only a verified ' +
        'Cf-Access-Jwt-Assertion is accepted; other proxy identity headers are ignored. ' +
        'Use explicit IP/CIDR for defense-in-depth.',
    );
    return;
  }
  log.warn(
    'Webchat: WEBCHAT_TRUSTED_PROXY_IPS=auto — headers are NOT cryptographically verified. ' +
      'Ensure this server is ONLY reachable through your proxy (Azure/Cloudflare). ' +
      'Direct access allows header forgery. Use explicit IP/CIDR for defense-in-depth, and behind ' +
      'Cloudflare Access set WEBCHAT_CF_ACCESS_TEAM_DOMAIN + WEBCHAT_CF_ACCESS_AUD to verify its token.',
  );
}

// ── Internals ─────────────────────────────────────────────────────────────

function extractBearer(req: IncomingMessage): string | undefined {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith('Bearer ')) return authHeader.slice(7);
  const wsProto = req.headers['sec-websocket-protocol'];
  if (!wsProto) return undefined;
  const protos = (Array.isArray(wsProto) ? wsProto.join(',') : wsProto).split(',').map((s) => s.trim());
  const bearer = protos.find((p) => p.startsWith('bearer.'));
  return bearer ? bearer.slice('bearer.'.length) : undefined;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function isLocalhost(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/, '');
  return clean === '127.0.0.1' || clean === '::1' || clean === 'localhost';
}

/**
 * A socket address in one canonical spelling: brackets and an IPv6 zone
 * dropped, lowercase, and an IPv4-mapped IPv6 address (`::ffff:10.0.0.5`,
 * what a dual-stack listener reports for an IPv4 peer) reduced to its IPv4.
 */
function canonicalIp(raw: string): string {
  const ip = raw
    .trim()
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
    .toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  return mapped ? mapped[1] : ip;
}

/**
 * One trusted-proxy entry as a subnet: an IPv4 or IPv6 address, optionally
 * with a CIDR prefix. An IPv4-mapped entry is taken as the IPv4 it maps
 * (`::ffff:10.0.0.0/104` is `10.0.0.0/8`). Null when it is not one.
 */
export function parseProxyEntry(entry: string): { address: string; prefix: number; family: 'ipv4' | 'ipv6' } | null {
  const [rawAddr, rawPrefix, extra] = entry.trim().split('/');
  if (extra !== undefined || !rawAddr) return null;
  const address = canonicalIp(rawAddr);
  const fam = net.isIP(address);
  if (!fam) return null;
  const max = fam === 4 ? 32 : 128;
  let prefix = max;
  if (rawPrefix !== undefined) {
    if (!/^\d{1,3}$/.test(rawPrefix)) return null;
    prefix = Number(rawPrefix);
    // A mapped spelling counts its prefix over 128 bits; 96 of them are the ::ffff: part.
    if (fam === 4 && address !== rawAddr.trim().toLowerCase()) prefix -= 96;
    // /0 trusts every address while reading as a restriction: refused, as
    // `auto` says the same thing honestly.
    if (prefix < 1 || prefix > max) return null;
  }
  return { address, prefix, family: fam === 4 ? 'ipv4' : 'ipv6' };
}

/** The peer address is one of the trusted-proxy entries (address or CIDR, IPv4 or IPv6). */
export function isTrustedProxyIp(ip: string, entries: string[]): boolean {
  const addr = canonicalIp(ip);
  const fam = net.isIP(addr);
  if (!fam) return false;
  const family = fam === 4 ? 'ipv4' : 'ipv6';
  for (const entry of entries) {
    const subnet = parseProxyEntry(entry);
    if (!subnet || subnet.family !== family) continue;
    const list = new net.BlockList();
    list.addSubnet(subnet.address, subnet.prefix, subnet.family);
    if (list.check(addr, family)) return true;
  }
  return false;
}

/** Published apps share this address (gateway/paths.ts appPathsEnabled; read here to avoid an import cycle). */
const appPathsOn = (env: NodeJS.ProcessEnv = process.env): boolean => env.WEBCHAT_APP_PATHS === '1';

/**
 * The operator chose to believe unsigned identity headers from the trusted proxy.
 *
 * NEVER combine this with excluding /apps/* from the front door's sign-in
 * (EasyAuth excludedPaths): an excluded path reaches this server without the
 * front door stripping a caller's own X-MS-* or X-Forwarded-User headers, and
 * only the raw-path check (request-guard.ts nonCanonicalPath) keeps such a
 * request from being re-read as another route. Startup warns when it is set.
 */
export const unsignedProxyTrust = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.WEBCHAT_TRUSTED_PROXY_UNSIGNED === '1';

async function authenticateTrustedProxy(req: IncomingMessage, remoteIp: string): Promise<{ identity: string } | null> {
  const cleanIp = remoteIp.replace(/^::ffff:/, '');
  const cfg = proxyCfg();
  if (!cfg.raw) return null;
  // The Serve listener carries tailnet visitors relayed by Tailscale Serve from
  // loopback; they are signed in by Serve's own login header (serveLoginOf). A
  // proxy header there is the visitor's to write, so a loopback (or `auto`)
  // trust entry must not turn it into an identity.
  if (arrivedOnServeListener(req)) return null;

  // Step 1 — the IP gate. This is the ONLY thing the trust mode changes.
  //   "auto" / "*"  → no gate. Safe only when the server is reachable
  //                   EXCLUSIVELY through the proxy (see the header note above).
  //   explicit list → the hop must match, so a direct :PORT hit from anywhere
  //                   else cannot assert an identity at all.
  if (!cfg.trustAny) {
    if (cfg.entries.length === 0) return null;
    if (!isTrustedProxyIp(cleanIp, cfg.entries)) return null;
  }

  // Step 2 — identity. BOTH modes read the same headers: pinning the proxy IP
  // narrows *who may assert* an identity, never *which headers carry one*.
  //
  // With Cloudflare Access verification configured, a verified assertion is
  // the ONLY identity source. The Azure pair and the generic header are
  // unsigned; honouring either beside a verified path would let a caller skip
  // the verification simply by sending those headers instead.
  if (cfAccessCfg().enabled) {
    const identity = req.headers['cf-access-authenticated-user-email'];
    const proof = req.headers['cf-access-jwt-assertion'];
    const user = Array.isArray(identity) ? identity[0] : identity;
    const assertion = Array.isArray(proof) ? proof[0] : proof;
    if (typeof user !== 'string' || !user || typeof assertion !== 'string' || !assertion) return null;
    const email = await verifyCfAccess(assertion, user, cleanIp);
    if (!email) return null;
    log.debug('Webchat platform proxy auth', {
      identity: email,
      platform: 'Cloudflare Access (verified)',
      remoteIp: cleanIp,
    });
    return { identity: email };
  }

  // With /apps/ on, a signed identity only. Every header below is unsigned: it names whoever the sender says, and only
  // the network position vouches for it. Behind App Service EasyAuth the
  // identity comes from its signed id token instead (step 1b of authenticate,
  // x-ms-token-aad-id-token); a lapsed token gets a 401 with the token-stale
  // hint, which the web app answers with /.auth/refresh. The operator may
  // still choose header trust (WEBCHAT_TRUSTED_PROXY_UNSIGNED=1), and even
  // then never for a published app's path, which the front door lets through
  // without a sign-in.
  if (appPathsOn() && !unsignedProxyTrust()) return null;
  const rawPath = (req.url ?? '/').split('?')[0];
  if (/^\/(?:ws\/)?apps(?:\/|$)/i.test(rawPath)) return null;

  for (const ph of PLATFORM_HEADERS) {
    const identity = req.headers[ph.identity];
    const proof = req.headers[ph.verify];
    if (identity && proof) {
      const user = Array.isArray(identity) ? identity[0] : identity;
      // Non-empty: an empty identity header would otherwise mint `webchat:`
      // with no handle and collide across callers.
      if (typeof user === 'string' && user) {
        log.debug('Webchat platform proxy auth', {
          identity: user,
          platform: ph.name,
          remoteIp: cleanIp,
        });
        return { identity: user };
      }
    }
  }

  const rawUser = req.headers[cfg.header];
  const user = Array.isArray(rawUser) ? rawUser[0] : rawUser;
  if (typeof user !== 'string' || !user) return null;
  log.debug('Webchat trusted proxy auth', { identity: user, remoteIp: cleanIp });
  return { identity: user };
}

// ── Tailscale Serve listener ────────────────────────────────────────────────
//
// Serve's login header proves nothing by itself: any process that can reach
// the port can send it. The boundary is the connection. server.ts opens a
// second, loopback-only listener for Serve (WEBCHAT_SERVE_PORT) and marks each
// socket it accepts; the header is believed on those sockets and nowhere else.
// Nothing but Serve should be pointed at that port.
//
// Installs that pointed Serve at the main port before the listener existed
// keep working: while Serve's own config still proxies to the main port, and
// to nothing on the Serve port, a main-port request from loopback addressed
// to that Serve name is believed as before. That legacy path trusts the Host
// header, which a tunnel or reverse proxy on this machine can forward as-is,
// so startup warns and names the command that moves Serve over; it closes the
// moment Serve points at the Serve listener.

const serveSockets = new WeakSet<object>();
let serveListenerPort: number | null = null;

/** The Serve listener is up on this port (null: not running). Called by server.ts. */
export function setServeListenerPort(port: number | null): void {
  serveListenerPort = port;
}

/** The Serve listener's port, or null when it is not running. */
export function currentServeListenerPort(): number | null {
  return serveListenerPort;
}

/** Mark a socket accepted on the Serve listener. Called by server.ts. */
export function markServeSocket(socket: object): void {
  serveSockets.add(socket);
}

/** The request's connection arrived on the dedicated Serve listener. */
export function arrivedOnServeListener(req: IncomingMessage): boolean {
  return serveSockets.has(req.socket);
}

/** Headers that only something relaying a visitor adds. */
const RELAY_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'forwarded',
  'x-real-ip',
  'cf-connecting-ip',
  'cf-ray',
  'tailscale-user-login',
];

/** The request was relayed by a proxy or tunnel rather than sent by a local browser. */
export function relayedRequest(req: IncomingMessage): boolean {
  return RELAY_HEADERS.some((h) => req.headers[h] !== undefined);
}

function mainPort(): number {
  return Number(process.env.WEBCHAT_PORT || DEFAULT_PORT);
}

function headerLogin(req: IncomingMessage): string | null {
  const raw = req.headers['tailscale-user-login'];
  const login = Array.isArray(raw) ? raw[0] : raw;
  return typeof login === 'string' && login.trim() ? login.trim() : null;
}

/** The Serve login this request carries, if it may be believed. */
async function serveLoginOf(req: IncomingMessage, remoteIp: string): Promise<string | null> {
  if (!isLocalhost(remoteIp)) return null;
  if (arrivedOnServeListener(req)) return headerLogin(req);
  if (!req.headers['tailscale-user-login']) return null;
  const routing = await serveRouting(mainPort(), serveListenerPort);
  if (routing.dedicated) return null;
  return tailscaleServeIdentity(req, remoteIp, routing.legacyHosts);
}

/**
 * The legacy Serve check, for a request on the MAIN port: Serve's
 * `Tailscale-User-Login` is honored only when the request arrives on loopback
 * AND is addressed to a name Serve fronts at the main port (`serveHosts`).
 * Weaker than the Serve listener, because Host is the client's to choose; see
 * the section comment above. Exported so the boundary is unit-tested directly.
 */
export function tailscaleServeIdentity(
  req: IncomingMessage,
  remoteIp: string,
  serveHosts: ReadonlySet<string>,
): string | null {
  if (!isLocalhost(remoteIp)) return null;
  const host = String(req.headers.host ?? '')
    .toLowerCase()
    .replace(/:443$/, '');
  if (!host || !serveHosts.has(host)) return null;
  return headerLogin(req);
}

/**
 * `tailscale whois` answers, briefly remembered per peer address. Every request
 * from a tailnet peer authenticates, and spawning the CLI for each one (a page
 * load is dozens) costs more than the request. Short on purpose: a peer whose
 * tailnet access is revoked, or whose node is reassigned, is re-asked within
 * WHOIS_TTL_MS. A miss (not a tailnet address) is remembered too, for less
 * time, so a scanner cannot make the server spawn a process per request.
 */
const WHOIS_TTL_MS = 30_000;
const WHOIS_MISS_TTL_MS = 10_000;
const WHOIS_CACHE_MAX = 1000;
const whoisCache = new Map<string, { login: string | null; at: number }>();
const whoisInFlight = new Map<string, Promise<string | null>>();

async function tailscaleWhois(ip: string): Promise<string | null> {
  const cleanIp = ip.replace(/^::ffff:/, '');
  const hit = whoisCache.get(cleanIp);
  if (hit && Date.now() - hit.at < (hit.login ? WHOIS_TTL_MS : WHOIS_MISS_TTL_MS)) return hit.login;
  const pending = whoisInFlight.get(cleanIp);
  if (pending) return pending;
  const lookup = runWhois(cleanIp).then((login) => {
    if (whoisCache.size >= WHOIS_CACHE_MAX) whoisCache.clear();
    whoisCache.set(cleanIp, { login, at: Date.now() });
    whoisInFlight.delete(cleanIp);
    return login;
  });
  whoisInFlight.set(cleanIp, lookup);
  return lookup;
}

/** Drop remembered whois answers and user writes. */
export function forgetAuthCaches(): void {
  whoisCache.clear();
  whoisInFlight.clear();
  recentUserWrites.clear();
}

function runWhois(cleanIp: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('tailscale', ['whois', '--json', cleanIp], { timeout: 3000 }, (err, stdout) => {
      if (err) {
        resolve(null);
        return;
      }
      try {
        const data = JSON.parse(stdout) as {
          UserProfile?: { LoginName?: string };
          Node?: { Hostinfo?: { Hostname?: string } };
        };
        resolve(data?.UserProfile?.LoginName || data?.Node?.Hostinfo?.Hostname || null);
      } catch {
        resolve(null);
      }
    });
  });
}

function normalizeId(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9._@+-]/g, '-');
}

/**
 * Canonicalize a webchat user_id so a hand-entered / granted id matches EXACTLY
 * what authenticateRequest() mints when that person actually logs in. Without
 * it, granting `webchat:Sam@Example.com` never matches the
 * `webchat:sam@example.com` the proxy-header (SSO/Entra) path produces.
 *
 *   webchat:tailscale:<id>  → webchat:tailscale:<normalizeId(id)>
 *   webchat:<id>            → webchat:<normalizeId(id)>
 *
 * These are the only two webchat id shapes authenticateRequest emits (tailscale
 * and proxy-header/bearer). Non-webchat ids (slack:…, discord:…) pass through
 * untouched — their handles belong to other channels and must not be folded.
 */
export function canonicalizeWebchatUserId(id: string): string {
  const parts = id.split(':');
  if (parts[0] !== 'webchat' || parts.length < 2) return id;
  if (parts[1] === 'tailscale') {
    const handle = parts.slice(2).join(':');
    return handle ? `webchat:tailscale:${normalizeId(handle)}` : id;
  }
  const handle = parts.slice(1).join(':');
  return handle ? `webchat:${normalizeId(handle)}` : id;
}

/**
 * A browser on THIS machine that the server will not sign in: it came over
 * loopback, named the host `localhost` (so it is not a proxy forwarding a
 * visitor under the public name), carries no Serve identity, and nothing else
 * it sent authenticates it. With Tailscale sign-in on, such a visitor should
 * be sent to the tailnet address, where the same person IS signed in. Quiet:
 * no audit row for the probe itself.
 */
export async function loopbackVisitorWithoutSignIn(req: IncomingMessage): Promise<boolean> {
  if (!tailscaleEnabled()) return false;
  const remoteIp = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
  if (!isLocalhost(remoteIp)) return false;
  const host = String(req.headers.host ?? '')
    .replace(/:\d+$/, '')
    .toLowerCase();
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) return false;
  if (req.headers['tailscale-user-login']) return false;
  return !(await authenticate(req)).ok;
}

/** The Origin header names this same host (or is absent, as for non-browser clients). */
function sameOriginRequest(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === String(req.headers.host ?? '');
  } catch {
    return false;
  }
}

/**
 * This request's Tailscale identity, as a user id — for linking it to the
 * account signed in some other way. Null when Tailscale auth is off or the
 * caller is not a tailnet peer.
 */
export async function tailscaleIdentityOf(req: IncomingMessage): Promise<{ userId: string; login: string } | null> {
  if (!tailscaleEnabled()) return null;
  const remoteIp = (req.socket.remoteAddress ?? '127.0.0.1').replace(/^::ffff:/, '');
  const serveLogin = await serveLoginOf(req, remoteIp);
  const login = serveLogin ?? (await tailscaleWhois(remoteIp));
  return login ? { userId: `webchat:tailscale:${normalizeId(login)}`, login } : null;
}

/** The user id a verified OIDC identity signs in as, before links. */
export function oidcUserId(identity: string): string {
  return `webchat:${normalizeId(identity)}`;
}

const USER_WRITE_TTL_MS = 60_000;
const recentUserWrites = new Map<string, { name: string; at: number }>();

async function finalize(args: {
  source: AuthResult['source'];
  userId: string;
  displayName: string;
}): Promise<AuthResult> {
  // A sign-in linked to another account (signins.ts) authenticates AS that
  // account. The shared bearer token and the localhost owner are not a person
  // and are never linked.
  if (args.source !== 'bearer' && args.source !== 'localhost') {
    const account = await resolveLinkedUserId(args.userId);
    if (account !== args.userId) {
      await ensureOwnerRoleOnFirstLogin(account);
      return { ok: true, userId: account, displayName: args.displayName, source: args.source, signedInAs: args.userId };
    }
  }
  // Upsert the users row so every authenticated identity is visible in the
  // Permissions UI even before any role is granted. The display_name is
  // refreshed on each connect (upsert preserves null with COALESCE if the
  // adapter doesn't have one).
  //
  // Guarded behind hasTable so a deployment without the permissions module
  // still authenticates instead of throwing on a missing FK.
  //
  // One name per person, whichever path carried this request. The header
  // fallback names people by their principal (Jane.Doe@example.com) where a
  // verified sign-in names them by display name (Jane Doe); with tokens
  // expiring hourly a user flipped between the two — two names in the
  // history, and the web app, which recognised its own messages by name,
  // showed each one twice. The header path keeps the name already on record,
  // unless that is only another spelling of the header's own principal.
  let displayName = args.displayName;
  if (await hasTable(getDb(), 'users')) {
    try {
      if (args.source === 'proxy-header') {
        const known = (await getUser(args.userId))?.display_name;
        if (known && normalizeId(known) !== normalizeId(args.displayName)) displayName = known;
      }
      // The row only changes when the name does: skip the write when this
      // exact (id, name) was written moments ago. Bounded staleness — a row
      // removed meanwhile comes back within USER_WRITE_TTL_MS.
      const last = recentUserWrites.get(args.userId);
      // Recorded before the write so a burst of concurrent requests writes once.
      if (!last || last.name !== displayName || Date.now() - last.at >= USER_WRITE_TTL_MS) {
        if (recentUserWrites.size >= WHOIS_CACHE_MAX) recentUserWrites.clear();
        recentUserWrites.set(args.userId, { name: displayName, at: Date.now() });
        await upsertUser({
          id: args.userId,
          kind: 'webchat',
          display_name: displayName || null,
          created_at: new Date().toISOString(),
        });
      }
    } catch (err) {
      recentUserWrites.delete(args.userId);
      log.warn('Webchat: upsertUser failed during auth finalize', { userId: args.userId, err });
    }
  }
  await ensureOwnerRoleOnFirstLogin(args.userId);
  // One-shot: if the operator opted into Tailscale in the wizard, the FIRST
  // tailscale identity to authenticate is promoted to owner (co-owner with the
  // bearer bootstrap), then the flag disarms so later tailnet peers don't get it.
  if (args.source === 'tailscale' && (await getPromoteFirstTailscaleOwner())) {
    const granted = await grantOwnerRole(args.userId, 'webchat:first-tailscale-owner');
    // Disarm on the END STATE, not the return value: `granted` is also false
    // when the grant failed, and spending the one-shot then would leave no
    // owner to re-arm it.
    if (granted || (await isOwner(args.userId))) await setPromoteFirstTailscaleOwner(false);
  }
  return { ok: true, userId: args.userId, displayName, source: args.source };
}
