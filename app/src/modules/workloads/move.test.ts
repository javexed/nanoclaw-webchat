/**
 * Automatic moves: planned from the rooms and guards alone (pure), then
 * carried out stack by stack; a lost worker's stacks without data restart
 * elsewhere at once, and a stack with data gets a restore card after 15
 * minutes, once. Central-only stacks (egress, secrets) never go to a worker.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Member } from '../machines/members.js';
import type { Room } from './placement.js';
import type { Workload } from './store.js';

const NOW = 1_800_000_000_000;
const MIN = 60_000;

const state = {
  workloads: [] as Workload[],
  members: [] as Member[],
  linked: new Set<string>(),
  backups: new Map<string, Array<{ stamp: string; at: string }>>(),
  pins: new Map<string, string>(),
  composed: [] as Array<{ id: string; node: string; args: string[] }>,
  deployed: [] as Array<{ id: string; node: string; restore?: string; start?: boolean }>,
  removed: [] as Array<{ id: string; node: string }>,
  cards: [] as Array<{ title: string; payload: Record<string, unknown> }>,
  notes: [] as string[],
  secrets: new Set<string>(),
  failDeploy: new Set<string>(),
  stillApproved: true,
  sliceMb: 1 << 20,
};

vi.mock('../machines/links.js', () => ({
  callWorker: async (node: string, op: string, a: { dir?: string }) => {
    if (op === 'rmdir') state.removed.push({ id: String(a.dir), node });
    return [];
  },
  isLinked: (id: string) => state.linked.has(id),
  whenLinked: () => undefined,
}));
vi.mock('../machines/members.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../machines/members.js')>()),
  listMembers: async () => state.members,
  getMember: async (id: string) => state.members.find((m) => m.id === id) ?? null,
}));
vi.mock('../approvals/sessionless.js', () => ({
  registerSessionlessApprovalHandler: () => undefined,
  requestSessionlessApproval: async (r: { title: string; payload: Record<string, unknown> }) => (
    state.cards.push(r),
    'a1'
  ),
}));
vi.mock('./notify.js', () => ({
  notifyWorkloadAgent: async (_a: string, t: string) => void state.notes.push(t),
}));
vi.mock('./secrets.js', () => ({ hasSecrets: (id: string) => state.secrets.has(id) }));
vi.mock('../../audit.js', () => ({ audit: () => undefined }));
vi.mock('./backup.js', () => ({
  listBackups: (id: string) => state.backups.get(id) ?? [],
  backupWorkload: async (w: Workload) => {
    const b = { stamp: '20261102T000000Z', at: '2026-11-02 00:00 UTC' };
    state.backups.set(w.id, [b]);
    return b;
  },
}));
vi.mock('./control.js', () => ({
  buildsStillApproved: async () => state.stillApproved,
  deployOnNode: async (w: Workload, opts: { restore?: string; start?: boolean }) => {
    state.deployed.push({ id: w.id, node: w.node, ...opts });
    if (state.failDeploy.has(w.node)) return set(w.id, { state: 'failed', lastError: 'boom' });
    return set(w.id, { state: opts.start === false ? 'stopped' : 'running' });
  },
}));
vi.mock('./docker.js', () => ({
  LOCAL_NODE: 'local',
  compose: async (w: Workload, args: string[]) => void state.composed.push({ id: w.id, node: w.node, args }),
  // Every test stack still has its files on central.
  workDir: () => process.cwd(),
  sliceStatus: async () => ({ ok: true, memoryMaxMb: state.sliceMb }),
}));
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  return { ...real, default: { ...real, existsSync: () => true } };
});
vi.mock('./store.js', () => ({
  quotaFor: async () => ({ memoryMb: 1 << 20, cpus: 1000, diskGb: 1000 }),
  listWorkloads: async (f: { agentGroupId?: string; includeDeleted?: boolean } = {}) =>
    state.workloads.filter(
      (w) => (f.includeDeleted || w.state !== 'deleted') && (!f.agentGroupId || w.agentGroupId === f.agentGroupId),
    ),
  getWorkload: async (id: string) => state.workloads.find((w) => w.id === id) ?? null,
  updateWorkload: async (id: string, patch: Partial<Workload>) => set(id, patch),
  pinFor: async (a: string) => state.pins.get(a) ?? null,
}));

function set(id: string, patch: Partial<Workload>): Workload {
  const i = state.workloads.findIndex((w) => w.id === id);
  state.workloads[i] = { ...state.workloads[i], ...patch };
  return state.workloads[i];
}

const { hasData, movable, moveUnit, planMoves, removeLeftCopies, scalingSweep, unitsOf, __resetMovesForTest } =
  await import('./move.js');

function machine(id: string, over: Partial<Member> = {}): Member {
  return {
    id,
    name: id.toUpperCase(),
    role: 'worker',
    provider: 'manual',
    state: 'ready',
    facts: { cpus: 4, memTotalMb: 16000 },
    health: {
      cpus: 4,
      memTotalMb: 16000,
      memUsedMb: 4000,
      memNanoclawMb: 0,
      cpuUsed: 0,
      cpuNanoclaw: 0,
      diskTotalGb: 30,
      diskFreeGb: 20,
    },
    peaks: {},
    lastReport: NOW - 30_000,
    workloadsOn: true,
    isolation: 'ok',
    isolationAt: NOW,
    capMemoryMb: null,
    capCpus: null,
    ...over,
  } as Member;
}

function wl(
  id: string,
  agent: string,
  node: string,
  mem: number,
  data = false,
  over: Partial<Workload> = {},
): Workload {
  return {
    id,
    agentGroupId: agent,
    name: id,
    node,
    state: 'running',
    approvedMemoryMb: mem,
    approvedCpus: 1,
    movedAt: null,
    lostAt: null,
    restoreAskedAt: null,
    leftOn: [],
    placementReason: null,
    approvedShape: null,
    stack: {
      compose: { services: { app: {} }, ...(data ? { volumes: { db: {} } } : {}) },
      total: { memoryMb: mem, cpus: 1 },
    },
    ...over,
  } as Workload;
}

const room = (m: Member, free: number): Room => ({ machine: m, freeMemMb: free, freeCpus: 2 });
const guards = (over: Partial<Parameters<typeof planMoves>[2]> = {}) => ({
  now: NOW,
  traffic: () => NOW - 60 * MIN,
  pinned: () => false,
  centralOnly: () => false,
  hot: () => false,
  ...over,
});

beforeEach(() => {
  __resetMovesForTest();
  Object.assign(state, {
    workloads: [],
    members: [],
    linked: new Set(),
    backups: new Map(),
    pins: new Map(),
    composed: [],
    deployed: [],
    removed: [],
    cards: [],
    notes: [],
    secrets: new Set(),
    failDeploy: new Set(),
    stillApproved: true,
    sliceMb: 1 << 20,
  });
});

describe('the guards', () => {
  it('a stack with data moves only when idle 15 min and not moved in 24 h; pinned agents never', () => {
    const u = unitsOf([wl('a', 'ag', 'local', 512, true)])[0];
    expect(hasData(u.stacks[0])).toBe(true);
    expect(movable(u, guards())).toBe(true);
    expect(movable(u, guards({ traffic: () => NOW - 5 * MIN }))).toBe(false);
    const moved = unitsOf([wl('a', 'ag', 'local', 512, true, { movedAt: NOW - 3600_000 })])[0];
    expect(movable(moved, guards())).toBe(false);
    const stateless = unitsOf([wl('b', 'ag', 'local', 512, false, { movedAt: NOW - 60_000 })])[0];
    expect(movable(stateless, guards({ traffic: () => NOW }))).toBe(true);
    expect(movable(stateless, guards({ pinned: () => true }))).toBe(false);
    expect(movable(stateless, guards({ centralOnly: () => true }))).toBe(false);
  });

  it("groups an agent's stacks on a node into one unit", () => {
    const us = unitsOf([
      wl('a', 'ag', 'm-1', 512),
      wl('b', 'ag', 'm-1', 256),
      wl('c', 'ag', 'm-2', 128),
      wl('d', 'x', 'm-1', 64),
    ]);
    expect(us.map((u) => `${u.agentGroupId}@${u.node}:${u.memoryMb}`).sort()).toEqual([
      'ag@m-1:768',
      'ag@m-2:128',
      'x@m-1:64',
    ]);
  });
});

describe('planning', () => {
  it("brings central's stacks to a worker with room, largest first, one unit an hour", () => {
    const m1 = machine('m-1');
    const plans = planMoves(
      unitsOf([wl('a', 'ag1', 'local', 512), wl('b', 'ag2', 'local', 2048)]),
      [room(m1, 4000)],
      guards(),
    );
    expect(plans.map((p) => [p.unit.agentGroupId, p.to])).toEqual([['ag2', 'm-1']]);
    expect(plans[0].reason).toMatch(/^M-1: most free memory/);
  });

  it('never plans a move to a worker short of disk, or of a unit that runs on central only', () => {
    const short = machine('m-2', { health: { ...machine('m-2').health!, diskFreeGb: 1 } } as Partial<Member>);
    expect(planMoves(unitsOf([wl('a', 'ag1', 'local', 512)]), [room(short, 4000)], guards())).toEqual([]);
    const both = unitsOf([wl('a', 'ag1', 'local', 512), wl('s', 'ag1', 'local', 128)]);
    expect(
      planMoves(both, [room(machine('m-1'), 4000)], guards({ centralOnly: (w: Workload) => w.id === 's' })),
    ).toEqual([]);
  });

  it('relieves a hot worker with its largest unit that fits elsewhere', () => {
    const hot = machine('m-hot');
    const cool = machine('m-cool');
    const units = unitsOf([
      wl('a', 'ag1', 'm-hot', 1000),
      wl('b', 'ag2', 'm-hot', 6000),
      wl('c', 'ag3', 'm-cool', 100),
    ]);
    const plans = planMoves(units, [room(hot, 200), room(cool, 3000)], guards({ hot: (id) => id === 'm-hot' }));
    expect(plans[0]).toMatchObject({ to: 'm-cool' });
    expect(plans[0].unit.agentGroupId).toBe('ag1');
    expect(plans[0].reason).toMatch(/above 85% memory/);
  });

  it('empties the least-loaded worker when all of it fits on the others; never partly', () => {
    const a = machine('m-a');
    const b = machine('m-b');
    const units = unitsOf([wl('x', 'ag1', 'm-a', 300), wl('y', 'ag2', 'm-a', 200), wl('z', 'ag3', 'm-b', 4000)]);
    const plans = planMoves(units, [room(a, 5000), room(b, 1000)], guards());
    expect(plans.map((p) => [p.unit.agentGroupId, p.to]).sort()).toEqual([
      ['ag1', 'm-b'],
      ['ag2', 'm-b'],
    ]);
    expect(plans[0].reason).toMatch(/emptying M-A/);
    // One unit there that may not move (busy data stack): nothing moves.
    const busy = unitsOf([wl('x', 'ag1', 'm-a', 300, true), wl('y', 'ag2', 'm-a', 200), wl('z', 'ag3', 'm-b', 4000)]);
    expect(planMoves(busy, [room(a, 5000), room(b, 1000)], guards({ traffic: () => NOW }))).toEqual([]);
    // Does not fit: nothing moves.
    expect(planMoves(units, [room(a, 5000), room(b, 400)], guards())).toEqual([]);
  });
});

describe('moving', () => {
  it('stops, backs up, restores on the new node before starting, then removes the old copy', async () => {
    state.linked.add('m-1');
    state.members = [machine('m-1')];
    state.workloads = [wl('a', 'ag', 'local', 512, true)];
    const moved = await moveUnit(unitsOf(state.workloads)[0], 'm-1', 'test');
    expect(moved).toEqual(['a']);
    expect(state.composed.map((c) => `${c.node}:${c.args.join(' ')}`)).toEqual([
      'local:stop',
      'local:down --volumes --remove-orphans',
    ]);
    expect(state.deployed).toEqual([{ id: 'a', node: 'm-1', restore: '20261102T000000Z', start: true }]);
    expect(state.workloads[0]).toMatchObject({ node: 'm-1', placementReason: 'test', state: 'running' });
    expect(state.notes[0]).toMatch(/Moved a from central to M-1/);
    // Only a worker's folder is ever removed; central's is the stack's source on every node.
    expect(state.removed).toEqual([]);
  });

  it('a failed move cleans the new node and puts the stack back, running', async () => {
    state.linked.add('m-1');
    state.members = [machine('m-1')];
    state.failDeploy.add('m-1');
    state.workloads = [wl('a', 'ag', 'local', 512, true)];
    expect(await moveUnit(unitsOf(state.workloads)[0], 'm-1', 'test')).toEqual([]);
    expect(state.workloads[0]).toMatchObject({ node: 'local', state: 'running' });
    expect(state.workloads[0].lastError).toMatch(/not moved to M-1/);
    expect(state.composed.map((c) => `${c.node}:${c.args.join(' ')}`)).toEqual([
      'local:stop',
      'm-1:down --volumes --remove-orphans',
      'local:start',
    ]);
    expect(state.removed).toEqual([{ id: 'a', node: 'm-1' }]);
  });

  it('a failed move puts the stack back stopped, saying why, when its room on central was taken meanwhile', async () => {
    state.linked.add('m-1');
    state.members = [machine('m-1')];
    state.failDeploy.add('m-1');
    state.sliceMb = 1024;
    state.workloads = [wl('a', 'ag', 'local', 512, true), wl('b', 'bg', 'local', 768, false)];
    expect(await moveUnit(unitsOf(state.workloads)[0], 'm-1', 'test')).toEqual([]);
    expect(state.workloads[0]).toMatchObject({ node: 'local', state: 'stopped' });
    expect(state.workloads[0].lastError).toMatch(
      /not moved to M-1: boom; not enough workload memory to start a: 256 MB free, needs 512 MB/,
    );
    expect(state.composed.map((c) => `${c.node}:${c.args.join(' ')}`)).not.toContain('local:start');
  });

  it('leaves a stack whose build changed, or that holds secrets (to a worker), where it is', async () => {
    state.linked.add('m-1');
    state.members = [machine('m-1')];
    state.workloads = [wl('a', 'ag', 'local', 512)];
    state.stillApproved = false;
    expect(await moveUnit(unitsOf(state.workloads)[0], 'm-1', 'test')).toEqual([]);
    state.stillApproved = true;
    state.secrets.add('a');
    expect(await moveUnit(unitsOf(state.workloads)[0], 'm-1', 'test')).toEqual([]);
    expect(state.deployed).toEqual([]);
    expect(state.composed).toEqual([]);
  });

  it('a copy left on an unreachable worker is removed when it links again', async () => {
    state.linked.add('m-2');
    state.members = [machine('m-1'), machine('m-2')];
    state.workloads = [wl('a', 'ag', 'm-1', 512)];
    expect(await moveUnit(unitsOf(state.workloads)[0], 'm-2', 'm-1 stopped answering')).toEqual(['a']);
    expect(state.workloads[0]).toMatchObject({ node: 'm-2', leftOn: ['m-1'] });
    expect(state.removed).toEqual([]);
    await removeLeftCopies('m-1');
    expect(state.composed.at(-1)).toEqual({ id: 'a', node: 'm-1', args: ['down', '--volumes', '--remove-orphans'] });
    expect(state.removed).toEqual([{ id: 'a', node: 'm-1' }]);
    expect(state.workloads[0].leftOn).toEqual([]);
  });

  it("a move off a worker removes that worker's folder, never central's", async () => {
    state.linked.add('m-1');
    state.linked.add('m-2');
    state.members = [machine('m-1'), machine('m-2')];
    state.workloads = [wl('a', 'ag', 'm-1', 512, false)];
    expect(await moveUnit(unitsOf(state.workloads)[0], 'm-2', 'test')).toEqual(['a']);
    expect(state.removed).toEqual([{ id: 'a', node: 'm-1' }]);
  });
});

describe('a lost worker', () => {
  it('restarts its stacks without data elsewhere at once, and offers a restore for data stacks after 15 min, once', async () => {
    const gone = machine('m-gone', { lastReport: NOW - 30 * MIN });
    const ok = machine('m-ok');
    state.members = [gone, ok];
    state.linked.add('m-ok');
    state.workloads = [wl('web', 'ag1', 'm-gone', 256), wl('db', 'ag2', 'm-gone', 512, true)];
    state.backups.set('db', [{ stamp: '20261101T020000Z', at: '2026-11-01 02:00 UTC' }]);
    await scalingSweep(NOW);
    expect(state.deployed).toEqual([{ id: 'web', node: 'm-ok', restore: undefined, start: true }]);
    expect(state.workloads.find((w) => w.id === 'db')).toMatchObject({ node: 'm-gone', lostAt: NOW });
    expect(state.cards).toHaveLength(0);
    await scalingSweep(NOW + 16 * MIN);
    expect(state.cards).toHaveLength(1);
    expect(state.cards[0].title).toBe('Restore db elsewhere');
    expect(state.cards[0].payload).toMatchObject({ workloadId: 'db', stamp: '20261101T020000Z', node: 'm-gone' });
    await scalingSweep(NOW + 30 * MIN);
    expect(state.cards).toHaveLength(1);
    // The worker returns: the stack is no longer lost.
    state.members = [machine('m-gone', { lastReport: NOW + 31 * MIN }), ok];
    state.linked.add('m-gone');
    await scalingSweep(NOW + 31 * MIN);
    expect(state.workloads.find((w) => w.id === 'db')).toMatchObject({ lostAt: null, restoreAskedAt: null });
  });

  it('leaves pinned agents where they are', async () => {
    state.members = [machine('m-gone', { lastReport: NOW - 30 * MIN }), machine('m-ok')];
    state.linked.add('m-ok');
    state.pins.set('ag1', 'm-gone');
    state.workloads = [wl('web', 'ag1', 'm-gone', 256)];
    await scalingSweep(NOW);
    expect(state.deployed).toEqual([]);
  });
});

describe('rebalancing', () => {
  it('runs hourly only where an owner turned it on', async () => {
    state.linked.add('m-1');
    state.members = [machine('m-1')];
    state.workloads = [wl('a', 'ag', 'local', 512)];
    await scalingSweep(NOW);
    expect(state.deployed).toEqual([]);
    vi.stubEnv('NANOCLAW_WORKLOAD_AUTOMOVE', '1');
    try {
      await scalingSweep(NOW);
      expect(state.deployed).toEqual([{ id: 'a', node: 'm-1', restore: undefined, start: true }]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
