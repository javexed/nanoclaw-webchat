// The apps served under /apps/: which name leads to which service, and who may open it.
import { randomUUID } from 'crypto';

import { getDb, hasTable } from '../../../db/connection.js';

/** Who a route lets in. Empty everywhere = nobody but owners. */
export interface RouteAllow {
  /** Any signed-in person. */
  anyone?: boolean;
  /** NanoClaw user ids (`webchat:<sign-in name>`). */
  users?: string[];
  /** Members of these NanoClaw rooms. */
  rooms?: string[];
  /** NanoClaw roles. */
  roles?: Array<'owner' | 'admin'>;
  /**
   * A workload app published on the `apps` route (modules/workloads/apps):
   * who may open it is that app's own rule, read live at each request; the
   * other fields are not used.
   */
  workloadApp?: string;
}

/** The weakest sign-in a route accepts. */
export type MinAuth = 'any' | 'oidc';

export interface GatewayRoute {
  id: string;
  hostname: string;
  /** Upstream address, `host:port` (http). */
  target: string;
  allow: RouteAllow;
  minAuth: MinAuth;
  maxUploadMb: number | null;
  easyauthHeaders: boolean;
  enabled: boolean;
  expiresAt: number | null;
  createdBy: string | null;
  createdAt: number;
  updatedAt: number;
}

interface RouteRow {
  id: string;
  hostname: string;
  target: string;
  allow_json: string;
  min_auth: string;
  max_upload_mb: number | null;
  easyauth_headers: number;
  enabled: number;
  expires_at: number | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

const parseAllow = (raw: string): RouteAllow => {
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' ? (v as RouteAllow) : {};
  } catch {
    return {};
  }
};

const toRoute = (r: RouteRow): GatewayRoute => ({
  id: r.id,
  hostname: r.hostname,
  target: r.target,
  allow: parseAllow(r.allow_json),
  minAuth: r.min_auth === 'oidc' ? 'oidc' : 'any',
  maxUploadMb: r.max_upload_mb,
  easyauthHeaders: r.easyauth_headers === 1,
  enabled: r.enabled === 1,
  expiresAt: r.expires_at,
  createdBy: r.created_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const ready = async (): Promise<boolean> => hasTable(getDb(), 'webchat_gateway_routes');

export async function listRoutes(): Promise<GatewayRoute[]> {
  if (!(await ready())) return [];
  return ((await getDb().all(`SELECT * FROM webchat_gateway_routes ORDER BY hostname`)) as RouteRow[]).map(toRoute);
}

export async function getRoute(id: string): Promise<GatewayRoute | null> {
  if (!(await ready())) return null;
  const r = (await getDb().get(`SELECT * FROM webchat_gateway_routes WHERE id = ?`, id)) as RouteRow | undefined;
  return r ? toRoute(r) : null;
}

/** A route that may serve right now: enabled and not past its expiry. */
export const isLive = (r: GatewayRoute, now = Date.now()): boolean =>
  r.enabled && (r.expiresAt === null || r.expiresAt > now);

export type RouteInput = Pick<GatewayRoute, 'hostname' | 'target' | 'allow' | 'minAuth'> &
  Partial<Pick<GatewayRoute, 'maxUploadMb' | 'easyauthHeaders' | 'enabled' | 'expiresAt'>>;

export async function createRoute(
  input: RouteInput,
  createdBy: string | null,
  now = Date.now(),
): Promise<GatewayRoute> {
  const id = randomUUID();
  await getDb().run(
    `INSERT INTO webchat_gateway_routes
       (id, hostname, target, allow_json, min_auth, max_upload_mb, easyauth_headers, enabled, expires_at, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.hostname,
    input.target,
    JSON.stringify(input.allow),
    input.minAuth,
    input.maxUploadMb ?? null,
    input.easyauthHeaders ? 1 : 0,
    input.enabled === false ? 0 : 1,
    input.expiresAt ?? null,
    createdBy,
    now,
    now,
  );
  return (await getRoute(id))!;
}

export async function updateRoute(
  id: string,
  patch: Partial<RouteInput>,
  now = Date.now(),
): Promise<GatewayRoute | null> {
  const cur = await getRoute(id);
  if (!cur) return null;
  const next = { ...cur, ...patch };
  await getDb().run(
    `UPDATE webchat_gateway_routes SET hostname = ?, target = ?, allow_json = ?, min_auth = ?, max_upload_mb = ?,
       easyauth_headers = ?, enabled = ?, expires_at = ?, updated_at = ? WHERE id = ?`,
    next.hostname,
    next.target,
    JSON.stringify(next.allow),
    next.minAuth,
    next.maxUploadMb ?? null,
    next.easyauthHeaders ? 1 : 0,
    next.enabled ? 1 : 0,
    next.expiresAt ?? null,
    now,
    id,
  );
  return getRoute(id);
}

/** Stop serving an app. */
export async function deleteRoute(id: string): Promise<boolean> {
  if (!(await getRoute(id))) return false;
  await getDb().run(`DELETE FROM webchat_gateway_routes WHERE id = ?`, id);
  return true;
}
