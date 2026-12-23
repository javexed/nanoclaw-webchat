/**
 * The `apps` publishing route: a workload app opened at a path under
 * NanoClaw's own address, /apps/<name>/, through the web chat's /apps/ bridge
 * (channels/webchat/gateway/paths.ts). On when the bridge is
 * (WEBCHAT_APP_PATHS=1) and workloads are.
 *
 * Publishing an app here keeps one web chat gateway route (the table the
 * bridge reads) in step with the app: its target is the workload service's
 * address, and its allow list is `{ workloadApp: <app route id> }`, so who
 * may open it is the app's own rule (gateway/access.ts canOpen), read at every
 * request: a new member of the agent, a narrowed rule or an approver filled in
 * after the card all count at once.
 *
 * Identity stays the bridge's: the person signs in to NanoClaw and the app
 * gets a capability token. This route believes no header (`identify` is
 * null), and the upstream gateway never serves it (ownEdge).
 *
 * A route an owner made by hand for the same name and the same workload
 * service is taken over on publish (it already served that app); one that
 * serves anything else keeps the name: the publish is refused.
 */
import { isOwner } from '../../permissions/db/user-roles.js';
import { registerWorkloadAppAccess } from '../../../channels/webchat/gateway/authorize.js';
import {
  createRoute as createGatewayRoute,
  deleteRoute as deleteGatewayRoute,
  listRoutes as listGatewayRoutes,
  updateRoute as updateGatewayRoute,
  type GatewayRoute,
} from '../../../channels/webchat/gateway/store.js';
import { log } from '../../../log.js';
import { canAccessAgentGroup } from '../../permissions/access.js';
import { getUser } from '../../permissions/db/users.js';
import { canOpen } from '../gateway/access.js';
import { registerPublishingRoute } from '../gateway/publishing.js';
import { getRoute, listRoutes, type AppRoute } from '../routes.js';
import { workloadsSwitchedOn } from '../settings.js';
import { getWorkload, listWorkloads, type Workload } from '../store.js';

/** The /apps/ bridge is on (channels/webchat/gateway/paths.ts appPathsEnabled), and workloads are. */
export const appsRouteOn = (): boolean => process.env.WEBCHAT_APP_PATHS === '1' && workloadsSwitchedOn();

/** The host name the bridge finds an app by (`<name>.apps.internal`); only its first label matters. */
export const appsHostname = (app: string): string => `${app}.apps.internal`;

/** NanoClaw's public address, when this host knows it; '' when not (the link is then a path). */
export function publicOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const o = (env.WEBCHAT_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[^/\s]+$/.test(o) ? o : '';
}

export const appsUrl = (app: string): string => `${publicOrigin()}/apps/${app}/`;

const label = (hostname: string): string => hostname.split('.')[0];

/** The gateway route that serves an app: the one tied to it, else a hand-made one for the same name. */
export function gatewayRouteFor(r: AppRoute, routes: GatewayRoute[]): GatewayRoute | null {
  return (
    routes.find((g) => g.allow.workloadApp === r.id) ??
    routes.find((g) => g.allow.workloadApp === undefined && label(g.hostname) === r.app) ??
    null
  );
}

/** The service address an app route points at now, or null (not deployed, no such service). */
export async function targetOf(r: AppRoute): Promise<string | null> {
  const w = await getWorkload(r.workloadId);
  const addr = w && w.state !== 'deleted' ? w.addresses[r.service] : undefined;
  return addr ? `${addr}:${r.port}` : null;
}

/** Refused before a card: another route already holds this name for something else. */
export async function appsNameRefusal(app: string, workload: Workload | null): Promise<string | null> {
  const routes = await listGatewayRoutes();
  const mine = await listRoutes();
  for (const g of routes) {
    if (label(g.hostname) !== app) continue;
    const tied = g.allow.workloadApp;
    if (tied !== undefined) {
      const owner = mine.find((m) => m.id === tied);
      if (owner && workload && owner.workloadId === workload.id) continue;
      if (!owner) continue; // left over from an app since removed: taken over
      return `the app name ${app} is taken: pick another with --app`;
    }
    // Hand-made: taken over only when it already serves this workload.
    if (workload && Object.values(workload.addresses).some((a) => g.target.startsWith(`${a}:`))) continue;
    return `the app name ${app} is taken: pick another with --app`;
  }
  return null;
}

async function attach(r: AppRoute): Promise<void> {
  const target = await targetOf(r);
  const routes = await listGatewayRoutes();
  const g = gatewayRouteFor(r, routes);
  const allow = { workloadApp: r.id };
  if (g) {
    // The same service at its new address; a change of service is publish.ts's to judge.
    await updateGatewayRoute(g.id, { allow, enabled: true, ...(target ? { target } : {}) });
    return;
  }
  if (!target) return; // created when the workload has an address (tickApps)
  // Left over from an app since removed (appsNameRefusal let its name go): it still holds the host name.
  const apps = await listRoutes();
  for (const old of routes)
    if (
      label(old.hostname) === r.app &&
      old.allow.workloadApp !== undefined &&
      !apps.some((a) => a.id === old.allow.workloadApp)
    )
      await deleteGatewayRoute(old.id);
  await createGatewayRoute(
    { hostname: appsHostname(r.app), target, allow, minAuth: 'any' },
    `workload:${r.workloadId}`,
  );
}

async function detach(r: AppRoute): Promise<void> {
  for (const g of await listGatewayRoutes()) if (g.allow.workloadApp === r.id) await deleteGatewayRoute(g.id);
}

/** Keep each app's gateway route pointing at its service (addresses move on a redeploy or a move). */
export async function tickApps(on: boolean): Promise<void> {
  if (!on || !appsRouteOn()) return;
  for (const r of await listRoutes()) {
    if (r.kind !== 'apps') continue;
    const target = await targetOf(r);
    const g = gatewayRouteFor(r, await listGatewayRoutes());
    if (!g || g.allow.workloadApp !== r.id || (target && g.target !== target))
      await attach(r).catch((err) =>
        log.warn('Apps route: gateway route not updated', { app: r.app, err: String(err).slice(0, 200) }),
      );
  }
}

/**
 * Hand-made /apps/ routes that serve one of these workloads but belong to no
 * published app, as `ncl workloads routes` shows them.
 */
export async function handMadeRoutesOf(agentGroupId: string): Promise<Array<Record<string, unknown>>> {
  if (!appsRouteOn()) return [];
  const workloads = await listWorkloads({ agentGroupId });
  const out: Array<Record<string, unknown>> = [];
  for (const g of await listGatewayRoutes()) {
    if (g.allow.workloadApp !== undefined) continue;
    const [host, port] = [
      g.target.slice(0, g.target.lastIndexOf(':')),
      Number(g.target.slice(g.target.lastIndexOf(':') + 1)),
    ];
    const w = workloads.find((x) => Object.values(x.addresses).includes(host));
    if (!w) continue;
    const service = Object.entries(w.addresses).find(([, a]) => a === host)?.[0] ?? null;
    const app = label(g.hostname);
    // A sleeping stack counts: its first request wakes it.
    const up = w.state === 'running' || (w.state === 'stopped' && w.asleepAt !== null);
    out.push({
      app,
      workload: w.name,
      service,
      port,
      route: 'apps',
      who: 'set by an owner',
      url: g.enabled && up ? appsUrl(app) : null,
      state: !g.enabled ? 'route off' : up ? 'live' : 'workload not running',
    });
  }
  return out;
}

const openDeps = {
  userExists: async (id: string) => Boolean(await getUser(id)),
  isOwner,
  canAccessAgentGroup: async (u: string, g: string) => (await canAccessAgentGroup(u, g)).allowed,
};

// Who may open an app on this route: the app's own rule, live.
registerWorkloadAppAccess(async (appRouteId, userId) => {
  const r = await getRoute(appRouteId);
  if (!r || r.kind !== 'apps') return false;
  return (await canOpen(r, userId, openDeps)).ok;
});

registerPublishingRoute({
  kind: 'apps',
  label: 'NanoClaw (/apps/)',
  enabled: async () => appsRouteOn(),
  hostnameFor: async (app) => appsHostname(app),
  // The bridge signs people in with NanoClaw; no header is believed here.
  identify: async () => null,
  attach,
  detach,
  edgeState: async (r) =>
    gatewayRouteFor(r, await listGatewayRoutes())
      ? { ready: true }
      : { ready: false, problem: 'it has no /apps/ route yet' },
  urlFor: (app) => appsUrl(app),
  ownEdge: true,
});
