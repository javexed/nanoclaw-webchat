/**
 * The capability token in an /apps/<name>/~<token>/… address (paths.ts).
 *
 * Under /apps/ nothing else authenticates: the sign-in proxy is told to leave
 * those paths alone, NanoClaw's cookies and sign-in headers are ignored there,
 * and the app's page runs in an opaque origin. The token names one person and
 * one route, and is sealed with AES-256-GCM under a key derived from the
 * gateway's own key (apps-page.key): no one can forge or alter one, and the
 * person's id does not show in access logs.
 *
 * Lifetime: TOKEN_IDLE_MS after it was minted or last used (in this process),
 * never past TOKEN_MAX_MS from when it was minted. A token is never renewed
 * from itself: a fresh one comes only from /app-open/, which signs the person
 * in again. Signing out of NanoClaw ends every token the person held; that is
 * kept in the database (webchat_app_signouts), so it holds across restarts.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from '../../../config.js';
import { getDb, hasTable } from '../../../db/connection.js';

export const TOKEN_IDLE_MS = 45 * 60_000;
export const TOKEN_MAX_MS = 8 * 3_600_000;

export interface AppTokenClaims {
  /** Route id. */
  r: string;
  /** NanoClaw user id. */
  u: string;
  /** Display name. */
  n: string;
  /** Sign-in source (oidc, proxy-header, tailscale). */
  s: string;
  /** Minted at (ms). */
  i: number;
}

let baseKey: Buffer | null = null;
function gatewayKey(): Buffer {
  if (baseKey) return baseKey;
  const file = path.join(DATA_DIR, 'webchat', 'gateway', 'apps-page.key');
  try {
    baseKey = Buffer.from(fs.readFileSync(file, 'utf-8').trim(), 'base64url');
    if (baseKey.length < 32) throw new Error('short key');
  } catch {
    baseKey = randomBytes(32);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, baseKey.toString('base64url'), { mode: 0o600 });
  }
  return baseKey;
}
const sealKey = (): Buffer => createHmac('sha256', gatewayKey()).update('nanoclaw apps token v2').digest();

export function __resetAppTokenForTest(key?: Buffer): void {
  baseKey = key ?? null;
  lastUse.clear();
}

// In-process state: when each token was last used, per person. Both maps keep
// least-recently-used order (a use moves an entry to the end), so the oldest
// go first and one person minting tokens can only push out their own.
const lastUse = new Map<string, Map<string, number>>();
const MAX_TRACKED_USERS = 20_000;
const MAX_TRACKED_PER_USER = 200;

function touch(userId: string, id: string, now: number): void {
  let mine = lastUse.get(userId);
  if (mine) lastUse.delete(userId);
  else mine = new Map();
  lastUse.set(userId, mine);
  if (lastUse.size > MAX_TRACKED_USERS) lastUse.delete(lastUse.keys().next().value!);
  mine.delete(id);
  mine.set(id, now);
  if (mine.size > MAX_TRACKED_PER_USER) mine.delete(mine.keys().next().value!);
}

export function __trackedForTest(): { users: number; of(userId: string): number } {
  return { users: lastUse.size, of: (u) => lastUse.get(u)?.size ?? 0 };
}

/** When the person last signed out of NanoClaw (0: never, or no table yet). */
async function signedOutAt(userId: string): Promise<number> {
  const db = getDb();
  if (!(await hasTable(db, 'webchat_app_signouts'))) return 0;
  const row = (await db.get(`SELECT signed_out_at FROM webchat_app_signouts WHERE user_id = ?`, userId)) as
    { signed_out_at: number } | undefined;
  return row?.signed_out_at ?? 0;
}

export function mintAppToken(
  routeId: string,
  caller: { userId: string; displayName: string; source: string },
  now = Date.now(),
): string {
  const claims: AppTokenClaims = {
    r: routeId,
    u: caller.userId,
    n: caller.displayName.slice(0, 120),
    s: caller.source,
    i: now,
  };
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', sealKey(), iv);
  const body = Buffer.concat([c.update(JSON.stringify(claims), 'utf-8'), c.final()]);
  return Buffer.concat([iv, body, c.getAuthTag()]).toString('base64url');
}

export type TokenCheck = { ok: true; claims: AppTokenClaims } | { ok: false; reason: 'bad' | 'expired' };

/** Is this a live token for this route? Extends its idle time when it is. */
export async function verifyAppToken(token: string, routeId: string, now = Date.now()): Promise<TokenCheck> {
  if (!/^[A-Za-z0-9_-]{40,1400}$/.test(token)) return { ok: false, reason: 'bad' };
  const raw = Buffer.from(token, 'base64url');
  if (raw.length < 12 + 16 + 2) return { ok: false, reason: 'bad' };
  let claims: AppTokenClaims;
  try {
    const d = createDecipheriv('aes-256-gcm', sealKey(), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(raw.length - 16));
    const plain = Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString('utf-8');
    claims = JSON.parse(plain) as AppTokenClaims;
  } catch {
    return { ok: false, reason: 'bad' };
  }
  if (
    !claims ||
    typeof claims.r !== 'string' ||
    typeof claims.u !== 'string' ||
    typeof claims.n !== 'string' ||
    typeof claims.s !== 'string' ||
    typeof claims.i !== 'number'
  )
    return { ok: false, reason: 'bad' };
  // Bound to its route: another app's token is no token here.
  if (claims.r !== routeId) return { ok: false, reason: 'bad' };
  if (claims.i > now + 60_000 || now - claims.i > TOKEN_MAX_MS) return { ok: false, reason: 'expired' };
  if ((await signedOutAt(claims.u)) >= claims.i) return { ok: false, reason: 'expired' };
  const id = token.slice(0, 16);
  const seen = Math.max(claims.i, lastUse.get(claims.u)?.get(id) ?? 0);
  if (now - seen > TOKEN_IDLE_MS) return { ok: false, reason: 'expired' };
  touch(claims.u, id, now);
  return { ok: true, claims };
}

/**
 * Is a token that was good when a long-lived connection (an app WebSocket)
 * opened still good? Its cap from minting and the person's sign-outs apply;
 * its idle time does not (the connection is its use).
 */
export async function stillLive(claims: AppTokenClaims, now = Date.now()): Promise<boolean> {
  if (now - claims.i > TOKEN_MAX_MS) return false;
  return (await signedOutAt(claims.u)) < claims.i;
}

/** The person signed out of NanoClaw: every app token they hold ends, restarts included. */
export async function endAppTokensFor(userId: string, now = Date.now()): Promise<void> {
  const db = getDb();
  if (!(await hasTable(db, 'webchat_app_signouts'))) return;
  await db.run(
    `INSERT INTO webchat_app_signouts (user_id, signed_out_at) VALUES (?, ?)
     ON CONFLICT(user_id) DO UPDATE SET signed_out_at = MAX(signed_out_at, excluded.signed_out_at)`,
    userId,
    now,
  );
}
