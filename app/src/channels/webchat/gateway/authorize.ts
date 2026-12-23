// Who may use a route. Pure apart from the lookups it is handed, so the
// decision table is tested without a database.
import type { GatewayRoute } from './store.js';

export interface Caller {
  /** NanoClaw user id, or `token:<name>` for a service token. */
  userId: string;
  /** oidc | proxy-header | tailscale | token */
  source: string;
}

export interface AuthorizeDeps {
  isOwner(userId: string): Promise<boolean>;
  isGlobalAdmin(userId: string): Promise<boolean>;
  canAccessRoom(userId: string, roomId: string): Promise<boolean>;
}

export type Decision = { ok: true } | { ok: false; reason: 'weak-sign-in' | 'not-allowed' };

/** Who may open a published workload app (allow.workloadApp): its own rule, registered by the workloads module. */
export type WorkloadAppAccess = (appRouteId: string, userId: string) => Promise<boolean>;
let workloadAppAccess: WorkloadAppAccess | null = null;
export function registerWorkloadAppAccess(fn: WorkloadAppAccess | null): void {
  workloadAppAccess = fn;
}

export async function authorize(route: GatewayRoute, caller: Caller, deps: AuthorizeDeps): Promise<Decision> {
  // A service token was minted for this route alone (lookupToken checks the
  // route), and is the route's own grant: no allow list applies to it.
  if (caller.source === 'token') return { ok: true };
  if (route.minAuth === 'oidc' && caller.source !== 'oidc') return { ok: false, reason: 'weak-sign-in' };
  // Owners can always reach what they publish.
  if (await deps.isOwner(caller.userId)) return { ok: true };
  const a = route.allow;
  if (a.workloadApp !== undefined) {
    if (!workloadAppAccess) return { ok: false, reason: 'not-allowed' };
    return (await workloadAppAccess(a.workloadApp, caller.userId))
      ? { ok: true }
      : { ok: false, reason: 'not-allowed' };
  }
  if (a.anyone) return { ok: true };
  if (a.users?.includes(caller.userId)) return { ok: true };
  if (a.roles?.includes('admin') && (await deps.isGlobalAdmin(caller.userId))) return { ok: true };
  for (const room of a.rooms ?? []) if (await deps.canAccessRoom(caller.userId, room)) return { ok: true };
  return { ok: false, reason: 'not-allowed' };
}
