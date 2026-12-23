/**
 * The `apps` publishing route against a real database: on with the /apps/
 * bridge, the default, an expose that keeps a web chat gateway route in step,
 * who may open it read live from the app's rule, hand-made routes taken over
 * or listed, and unexpose removing the route.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { closeDb, getDb, initTestDb } = await import('../../../db/connection.js');
const { runMigrations } = await import('../../../db/migrations/index.js');
const { createAgentGroup } = await import('../../../db/agent-groups.js');
const { createUser } = await import('../../permissions/db/users.js');
const { addMember, removeMember } = await import('../../permissions/db/agent-group-members.js');
const { lookup } = await import('../../../cli/registry.js');
await import('../cli.js');
const publish = await import('../publish.js');
const apps = await import('./index.js');
const { registerPublishingRoute, publishingRoute } = await import('../gateway/publishing.js');
const { insertWorkload, updateWorkload } = await import('../store.js');
const { findRouteByApp, insertRoute, updateRoute } = await import('../routes.js');
const gw = await import('../../../channels/webchat/gateway/store.js');
const { authorize } = await import('../../../channels/webchat/gateway/authorize.js');

const host = { caller: 'host' as const };
const agent = { caller: 'agent' as const, sessionId: 's1', agentGroupId: 'ag-1', messagingGroupId: 'mg1' };
const expose = lookup('workloads-expose')!;
const routesCmd = lookup('workloads-routes')!;
const unexpose = lookup('workloads-unexpose')!;
const noRoles = { isOwner: async () => false, isGlobalAdmin: async () => false, canAccessRoom: async () => false };
const caller = (userId: string) => ({ userId, source: 'oidc' });

async function workload(name: string, address = '198.18.0.10') {
  const w = await insertWorkload({
    agentGroupId: 'ag-1',
    name,
    composeText: 'services: {}',
    stack: {
      compose: { services: { web: { image: 'nginx:1.27' } } },
      limits: { web: { memoryMb: 256, cpus: 0.25 } },
      total: { memoryMb: 256, cpus: 0.25 },
    },
    addresses: { web: address },
    expiresAt: null,
    createdBy: 'agent:ag-1',
    approvedShape: null,
  });
  return updateWorkload(w.id, { state: 'running' });
}

const at = () => new Date().toISOString();

beforeEach(async () => {
  await initTestDb();
  await runMigrations(getDb());
  vi.stubEnv('WEBCHAT_APP_PATHS', '1');
  vi.stubEnv('NANOCLAW_WORKLOADS', '1');
  vi.stubEnv('NANOCLAW_WORKLOAD_GATEWAY_PORT', '');
  vi.stubEnv('WEBCHAT_PUBLIC_URL', 'https://nc.example.com');
  await createAgentGroup({ id: 'ag-1', name: 'AG', folder: 'ag-1', agent_provider: null, created_at: at() });
  for (const u of ['webchat:mia@example.com', 'webchat:sam@example.com'])
    await createUser({ id: u, kind: 'webchat', display_name: u, created_at: at() });
  await addMember({ user_id: 'webchat:mia@example.com', agent_group_id: 'ag-1', added_by: null, added_at: at() });
});
afterEach(async () => {
  await closeDb();
  vi.unstubAllEnvs();
});

describe('the apps route', () => {
  it('is on with the /apps/ bridge and workloads, and is the default', async () => {
    expect(await publishingRoute('apps')!.enabled()).toBe(true);
    // Another route on too: /apps/ is still the default, no --route needed.
    registerPublishingRoute({
      kind: 'tailnet',
      label: 'your tailnet',
      enabled: async () => true,
      hostnameFor: async (a) => `${a}.tail1.ts.net`,
      identify: async () => null,
    });
    expect((await publish.pickRoute()).kind).toBe('apps');
    vi.stubEnv('WEBCHAT_APP_PATHS', '');
    expect(await publishingRoute('apps')!.enabled()).toBe(false);
    await expect(publish.pickRoute('apps')).rejects.toThrow(/apps route is not on/);
  });

  it('cards the /apps/ address and the audience, without asking', async () => {
    await workload('majorlogs');
    const c = (await expose.precheck!(
      expose.parseArgs({ name: 'majorlogs', service: 'web', port: 80, reason: 'logs' }),
      agent,
    ))!;
    expect(c.summary).toContain('for the agent’s members');
    expect(c.detail!.split('\n')).toEqual([
      'Address: https://nc.example.com/apps/majorlogs/',
      'Serves: "majorlogs" service "web", port 80',
      'Who can open: the agent’s members',
      'To change who can open it: approve, then Agent → Apps.',
    ]);
    expect(c.pin).toMatchObject({ route: 'apps', who: 'agent-members', app: 'majorlogs' });
  });

  it('keeps a gateway route in step; who may open it is the app’s rule, live; unexpose removes it', async () => {
    await workload('majorlogs');
    const out = (await expose.handler(
      expose.parseArgs({ group: 'ag-1', name: 'majorlogs', service: 'web', port: 80, reason: 'x' }),
      host,
    )) as Record<string, unknown>;
    expect(out).toMatchObject({ app: 'majorlogs', route: 'apps', url: 'https://nc.example.com/apps/majorlogs/' });
    const r = (await findRouteByApp('majorlogs'))!;
    const [g] = await gw.listRoutes();
    expect(g).toMatchObject({
      hostname: 'majorlogs.apps.internal',
      target: '198.18.0.10:80',
      allow: { workloadApp: r.id },
    });

    // agent-members: a member, not someone else; membership counts at once.
    expect((await authorize(g, caller('webchat:mia@example.com'), noRoles)).ok).toBe(true);
    expect((await authorize(g, caller('webchat:sam@example.com'), noRoles)).ok).toBe(false);
    expect((await authorize(g, caller('webchat:nobody@example.com'), noRoles)).ok).toBe(false);
    await removeMember('webchat:mia@example.com', 'ag-1');
    expect((await authorize(g, caller('webchat:mia@example.com'), noRoles)).ok).toBe(false);
    // Wider and narrower rules count at once too.
    await updateRoute(r.id, { who: 'signed-in' });
    expect((await authorize(g, caller('webchat:sam@example.com'), noRoles)).ok).toBe(true);
    await updateRoute(r.id, { who: 'specific', emails: ['sam@example.com'] });
    expect((await authorize(g, caller('webchat:sam@example.com'), noRoles)).ok).toBe(true);
    expect((await authorize(g, caller('webchat:mia@example.com'), noRoles)).ok).toBe(false);
    await updateRoute(r.id, { who: 'only-me', ownerUserId: 'webchat:mia@example.com' });
    expect((await authorize(g, caller('webchat:mia@example.com'), noRoles)).ok).toBe(true);
    expect((await authorize(g, caller('webchat:sam@example.com'), noRoles)).ok).toBe(false);
    // A header from another kind counts for nothing here.
    expect(
      await publishingRoute('apps')!.identify(
        { headers: { 'tailscale-user-login': 'sam' }, peer: '127.0.0.1' },
        {
          id: r.id,
          app: 'majorlogs',
          hostname: 'majorlogs.apps.internal',
          agentGroupId: 'ag-1',
        },
      ),
    ).toBeNull();

    await unexpose.handler(unexpose.parseArgs({ group: 'ag-1', app: 'majorlogs' }), host);
    expect(await gw.listRoutes()).toEqual([]);
  });

  it('takes over a name whose app is gone, instead of failing on its left-over route', async () => {
    await workload('majorlogs');
    await gw.createRoute(
      { hostname: 'majorlogs.apps.internal', target: '198.18.9.9:80', allow: { workloadApp: 'gone' }, minAuth: 'any' },
      null,
    );
    await expose.handler(
      expose.parseArgs({ group: 'ag-1', name: 'majorlogs', service: 'web', port: 80, reason: 'x' }),
      host,
    );
    const r = (await findRouteByApp('majorlogs'))!;
    expect((await gw.listRoutes()).map((g) => [g.target, g.allow])).toEqual([
      ['198.18.0.10:80', { workloadApp: r.id }],
    ]);
  });

  it('asking again leaves an app on the route it is on, unless another is named', async () => {
    registerPublishingRoute({
      kind: 'tailnet',
      label: 'your tailnet',
      enabled: async () => true,
      hostnameFor: async (a) => `${a}.tail1.ts.net`,
      identify: async () => null,
      ownEdge: true,
    });
    const w = await workload('majorlogs');
    await insertRoute({
      app: 'majorlogs',
      workloadId: w!.id,
      agentGroupId: 'ag-1',
      service: 'web',
      port: 80,
      kind: 'tailnet',
      who: 'agent-members',
      ownerUserId: null,
      ticket: null,
      createdBy: 'host',
    });
    expect((await publish.pickRoute(undefined, 'majorlogs')).kind).toBe('tailnet');
    expect((await publish.pickRoute('apps', 'majorlogs')).kind).toBe('apps');
    expect((await publish.pickRoute(undefined, 'another')).kind).toBe('apps');
  });

  it('follows the service when its address moves', async () => {
    const w = await workload('majorlogs');
    await expose.handler(
      expose.parseArgs({ group: 'ag-1', name: 'majorlogs', service: 'web', port: 80, reason: 'x' }),
      host,
    );
    await updateWorkload(w.id, { addresses: { web: '198.18.1.20' } });
    await apps.tickApps(true);
    expect((await gw.listRoutes())[0].target).toBe('198.18.1.20:80');
  });

  it('takes over a hand-made route for the same workload, and lists one it has not taken', async () => {
    await workload('majorlogs', '198.18.0.14');
    const hand = await gw.createRoute(
      { hostname: 'majorlogs.apps.internal', target: '198.18.0.14:80', allow: {}, minAuth: 'any' },
      'host',
    );
    const listed = (await routesCmd.handler(routesCmd.parseArgs({}), agent)) as Array<Record<string, unknown>>;
    expect(listed).toEqual([
      expect.objectContaining({
        app: 'majorlogs',
        workload: 'majorlogs',
        service: 'web',
        port: 80,
        route: 'apps',
        url: 'https://nc.example.com/apps/majorlogs/',
        state: 'live',
      }),
    ]);
    await expose.handler(
      expose.parseArgs({ group: 'ag-1', name: 'majorlogs', service: 'web', port: 80, reason: 'x' }),
      host,
    );
    const all = await gw.listRoutes();
    expect(all).toHaveLength(1);
    expect(all[0].id).toBe(hand.id);
    expect(all[0].allow.workloadApp).toBe((await findRouteByApp('majorlogs'))!.id);
  });

  it('counts a sleeping stack as open (its first request wakes it)', async () => {
    const w = await workload('majorlogs');
    await expose.handler(
      expose.parseArgs({ group: 'ag-1', name: 'majorlogs', service: 'web', port: 80, reason: 'x' }),
      host,
    );
    await updateWorkload(w.id, { state: 'stopped', asleepAt: Date.now() });
    const [v] = (await routesCmd.handler(routesCmd.parseArgs({}), agent)) as Array<Record<string, unknown>>;
    expect(v).toMatchObject({ state: 'live', url: 'https://nc.example.com/apps/majorlogs/' });
    await updateWorkload(w.id, { asleepAt: null });
    const [off] = (await routesCmd.handler(routesCmd.parseArgs({}), agent)) as Array<Record<string, unknown>>;
    expect(off).toMatchObject({ state: 'workload not running', url: null });
  });

  it('refuses a name a hand-made route uses for something else', async () => {
    await workload('ledger');
    await gw.createRoute(
      { hostname: 'ledger.apps.test', target: '203.0.113.7:3221', allow: {}, minAuth: 'any' },
      'host',
    );
    await expect(publish.planExpose('ag-1', { name: 'ledger', service: 'web', port: 80 })).rejects.toThrow(
      /ledger is taken/,
    );
  });
});
