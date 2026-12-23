/**
 * Automatic moves. Nobody moves stacks by hand; this does, and says why:
 *
 *   rebalancing   a worker above 85% memory for 15 minutes gives up an agent's
 *                 stacks to a worker with room; stacks on central move to a
 *                 worker as soon as one has room
 *   consolidation the least-loaded worker is emptied onto the others when
 *                 everything on it fits there; it is then reported idle
 *   failure       a worker that stops answering: its stacks without data
 *                 restart elsewhere at once; for a stack with data, after 15
 *                 minutes an approval card offers a restore elsewhere from
 *                 its last backup
 *
 * The unit that moves is one agent's stacks on one node (they share a
 * workload network). A stack with data moves only when it had no traffic for
 * 15 minutes, has not moved in 24 hours, and the move relieves a hot worker
 * or empties one. Rebalancing and consolidation run hourly; failure handling
 * every minute. Pinned agents never move. Targets are the workers an owner
 * turned "Run workloads here" on for, as for a new stack (placement.ts).
 *
 * A move deploys like any start (control.ts): images go from central, builds
 * are held to the approved Dockerfiles. A stack whose build no longer matches
 * its approval stays where it is. Stacks that run on central only (runtime
 * egress, secrets) never go to a worker. Rebalancing and consolidation run
 * only with NANOCLAW_WORKLOAD_AUTOMOVE=1 (placement stays opt-in); failure
 * handling always runs.
 */
import fs from 'fs';
import path from 'path';

import { audit } from '../../audit.js';
import { log } from '../../log.js';
import { registerSessionlessApprovalHandler, requestSessionlessApproval } from '../approvals/sessionless.js';
import { callWorker, isLinked } from '../machines/links.js';
import { getMember, isHealthy, listMembers, type Member } from '../machines/members.js';
import { backupWorkload, listBackups } from './backup.js';
import { buildsStillApproved, deployOnNode } from './control.js';
import { withRoomToRun } from './room.js';
import { compose, LOCAL_NODE, workDir } from './docker.js';
import { notifyWorkloadAgent } from './notify.js';
import { LOCAL, MIN_DISK_FREE_GB, placeWorkload, workerRooms, type Room } from './placement.js';
import { hasSecrets } from './secrets.js';
import { autoMovesOn } from './settings.js';
import { approvedEgress, decodeApproved } from './shape.js';
import { trafficAt } from './sleep.js';
import { getWorkload, listWorkloads, pinFor, updateWorkload, type Workload } from './store.js';

const MIN = 60_000;
export const HOT_RATIO = 0.85;
export const HOT_FOR_MS = 15 * MIN;
export const IDLE_FOR_MS = 15 * MIN;
export const MOVE_EVERY_MS = 24 * 60 * MIN;
export const LOST_WAIT_MS = 15 * MIN;
const HOURLY_MS = 60 * MIN;
export const RESTORE_ACTION = 'workload.restore-elsewhere';

const hotSince = new Map<string, number>();
const idleSince = new Map<string, number>();

/** Does the stack keep data (named volumes)? Static, so it is known even when its worker is gone. */
export function hasData(w: Workload): boolean {
  const vols = w.stack.compose.volumes;
  return !!vols && typeof vols === 'object' && Object.keys(vols).length > 0;
}

/** Runs on central only: its runtime egress proxy, or its secrets, live there. */
export const centralOnly = (w: Workload): boolean =>
  Object.keys(approvedEgress(decodeApproved(w.approvedShape))).length > 0 || hasSecrets(w.id);

export interface Unit {
  agentGroupId: string;
  node: string;
  stacks: Workload[];
  memoryMb: number;
}

/** One agent's live stacks on one node, the thing that moves. Pure. */
export function unitsOf(workloads: Workload[]): Unit[] {
  const by = new Map<string, Unit>();
  for (const w of workloads) {
    if (w.state !== 'running' && w.state !== 'stopped') continue;
    const k = `${w.agentGroupId}\u0000${w.node}`;
    const u = by.get(k) ?? { agentGroupId: w.agentGroupId, node: w.node, stacks: [], memoryMb: 0 };
    u.stacks.push(w);
    u.memoryMb += w.approvedMemoryMb;
    by.set(k, u);
  }
  return [...by.values()];
}

export interface Guards {
  now: number;
  traffic: (id: string) => number;
  pinned: (agentGroupId: string) => boolean;
  centralOnly: (w: Workload) => boolean;
}

/**
 * May this unit move to a worker now? Data stacks: idle 15 min and not moved
 * in 24 h. Pinned agents, and units holding a central-only stack, never. Pure.
 */
export function movable(u: Unit, g: Guards): boolean {
  if (g.pinned(u.agentGroupId)) return false;
  return u.stacks.every(
    (w) =>
      !g.centralOnly(w) &&
      (!hasData(w) ||
        (g.now - g.traffic(w.id) >= IDLE_FOR_MS && (w.movedAt === null || g.now - w.movedAt >= MOVE_EVERY_MS))),
  );
}

export interface Plan {
  unit: Unit;
  to: string;
  reason: string;
}

const gb = (mb: number): string => `${(mb / 1024).toFixed(1)} GB`;

/** Has the worker the disk a deploy needs (placeWorkload's rule)? Without this a move that can only fail is planned every hour. Pure. */
const canTake = (r: Room): boolean => (r.machine.health?.diskFreeGb ?? MIN_DISK_FREE_GB) >= MIN_DISK_FREE_GB;

/** The worker (other than the unit's node) with the most free memory that can take it, or null. Pure. */
function bestRoom(rooms: Room[], u: Unit, from: string): Room | null {
  return (
    [...rooms]
      .filter((r) => r.machine.id !== from && r.freeMemMb >= u.memoryMb && canTake(r))
      .sort((a, b) => b.freeMemMb - a.freeMemMb)[0] ?? null
  );
}

/**
 * This hour's moves: relieve hot workers, then bring central's stacks onto a
 * worker with room, then empty the least-loaded worker if all of it fits on
 * the others. At most one unit per source node per hour, except an emptying.
 * Pure (rooms already count what is placed; each planned move updates them).
 */
export function planMoves(units: Unit[], rooms: Room[], g: Guards & { hot: (machineId: string) => boolean }): Plan[] {
  const plans: Plan[] = [];
  const free = new Map(rooms.map((r) => [r.machine.id, r.freeMemMb]));
  const live = (): Room[] => rooms.map((r) => ({ ...r, freeMemMb: free.get(r.machine.id) ?? r.freeMemMb }));
  const take = (u: Unit, to: Room, reason: string) => {
    plans.push({ unit: u, to: to.machine.id, reason });
    free.set(to.machine.id, (free.get(to.machine.id) ?? 0) - u.memoryMb);
    if (free.has(u.node)) free.set(u.node, (free.get(u.node) ?? 0) + u.memoryMb);
  };
  const ok = (u: Unit) => movable(u, g) && !plans.some((p) => p.unit === u);

  // 1. Hot workers: the largest unit that fits elsewhere.
  for (const r of rooms.filter((x) => g.hot(x.machine.id))) {
    const here = units.filter((u) => u.node === r.machine.id && ok(u)).sort((a, b) => b.memoryMb - a.memoryMb);
    for (const u of here) {
      const to = bestRoom(live(), u, u.node);
      if (to) {
        take(u, to, `${to.machine.name}: ${r.machine.name} was above ${HOT_RATIO * 100}% memory`);
        break;
      }
    }
  }
  // 2. Central's stacks go to a worker with room (one unit an hour).
  const central = units.filter((u) => u.node === LOCAL && ok(u)).sort((a, b) => b.memoryMb - a.memoryMb);
  for (const u of central) {
    const to = bestRoom(live(), u, LOCAL);
    if (to) {
      take(u, to, `${to.machine.name}: most free memory; fits ${gb(u.memoryMb)}`);
      break;
    }
  }
  // 3. Consolidation: empty the least-loaded worker when everything on it fits on the others.
  const loaded = rooms
    .map((r) => ({ r, units: units.filter((u) => u.node === r.machine.id) }))
    .filter((x) => x.units.length > 0 && !plans.some((p) => p.unit.node === x.r.machine.id || p.to === x.r.machine.id));
  if (rooms.length >= 2 && loaded.length) {
    const least = loaded.sort(
      (a, b) => a.units.reduce((n, u) => n + u.memoryMb, 0) - b.units.reduce((n, u) => n + u.memoryMb, 0),
    )[0];
    if (least.units.every(ok)) {
      const trial = new Map(free);
      const picks: Array<{ u: Unit; to: Room }> = [];
      for (const u of [...least.units].sort((a, b) => b.memoryMb - a.memoryMb)) {
        const to = [...rooms]
          .filter(
            (x) => x.machine.id !== least.r.machine.id && (trial.get(x.machine.id) ?? 0) >= u.memoryMb && canTake(x),
          )
          .sort((a, b) => (trial.get(b.machine.id) ?? 0) - (trial.get(a.machine.id) ?? 0))[0];
        if (!to) {
          picks.length = 0;
          break;
        }
        trial.set(to.machine.id, (trial.get(to.machine.id) ?? 0) - u.memoryMb);
        picks.push({ u, to });
      }
      for (const p of picks)
        take(p.u, p.to, `${p.to.machine.name}: emptying ${least.r.machine.name}, the least-loaded worker`);
    }
  }
  return plans;
}

// ── moving ────────────────────────────────────────────────────────────────────

const nodeName = async (node: string): Promise<string> =>
  node === LOCAL_NODE ? 'central' : ((await getMember(node))?.name ?? node);

/**
 * Move one agent's stacks from one node to another. Each stack is stopped
 * where it is; a stack with data is backed up there (to central) and its
 * volumes restored on the new node before it starts; then the old copy is
 * removed. A failure puts that stack back where it was. A source that is not
 * reachable keeps its copy until it links again (leftOn).
 */
export async function moveUnit(u: Unit, to: string, reason: string, now = Date.now()): Promise<string[]> {
  const moved: string[] = [];
  const from = u.node;
  const fromLinked = from === LOCAL_NODE || isLinked(from);
  for (const w0 of u.stacks) {
    const w = (await getWorkload(w0.id)) ?? w0;
    if (w.node !== from) continue;
    if (to !== LOCAL_NODE && centralOnly(w)) continue;
    if (!(await buildsStillApproved(w))) {
      log.info('Workload not moved: its build changed since the approval', { workloadId: w.id });
      continue;
    }
    const wasRunning = w.state === 'running';
    let stamp: string | undefined;
    try {
      if (fromLinked && wasRunning) await compose(w, ['stop'], 300_000);
      if (hasData(w)) {
        stamp = fromLinked
          ? (await backupWorkload({ ...w, state: 'stopped' }, new Date(now)))?.stamp
          : listBackups(w.id)[0]?.stamp;
        if (!stamp) throw new Error('no backup to move its data with');
      }
    } catch (err) {
      if (fromLinked && wasRunning) await compose(w, ['start'], 300_000).catch(() => undefined);
      log.warn('Workload move aborted before it started', { workloadId: w.id, err: String(err) });
      continue;
    }
    const placed = await updateWorkload(w.id, {
      node: to,
      placementReason: reason,
      movedAt: now,
      lostAt: null,
      restoreAskedAt: null,
    });
    const done = await deployOnNode(placed, { restore: stamp, start: wasRunning }).catch(async (err: unknown) =>
      updateWorkload(w.id, { state: 'failed', lastError: String((err as Error).message ?? err).slice(-2000) }),
    );
    if (done.state === 'failed') {
      log.warn('Workload move failed; putting it back', { workloadId: w.id, to, err: done.lastError });
      // Clean what the failed attempt left on the new node, while the record still names it.
      await removeCopy({ ...done, node: to }).catch(() => undefined);
      const back = await updateWorkload(w.id, {
        node: from,
        placementReason: w.placementReason,
        movedAt: w.movedAt,
        lastError: `not moved to ${await nodeName(to)}: ${done.lastError ?? 'failed'}`.slice(-2000),
      });
      // Back where it was, if there is still room there (room.ts): its share went with the move.
      let up = wasRunning;
      if (fromLinked && wasRunning)
        await withRoomToRun(back, () => compose(back, ['start'], 300_000)).catch(async (err: unknown) => {
          const why = String((err as Error).message ?? err);
          // Room could not be read: started as before, best effort.
          if (!why.startsWith('not enough'))
            return compose(back, ['start'], 300_000).then(
              () => undefined,
              () => undefined,
            );
          up = false;
          await updateWorkload(w.id, { lastError: `${back.lastError ?? ''}; ${why}`.slice(-2000) });
        });
      await updateWorkload(w.id, { state: up ? 'running' : 'stopped' });
      continue;
    }
    if (fromLinked)
      await removeCopy({ ...done, node: from }).catch((err) =>
        log.warn('Old copy of a moved workload not removed', { workloadId: w.id, from, err: String(err) }),
      );
    else await updateWorkload(w.id, { leftOn: [...new Set([...done.leftOn, from])] });
    moved.push(w.name);
    audit({ type: 'workload.move', actor: 'system', effect: 'allow', reason, detail: { workload: w.id, from, to } });
  }
  if (moved.length) {
    await notifyWorkloadAgent(
      u.agentGroupId,
      `[System] Moved ${moved.join(', ')} from ${await nodeName(from)} to ${await nodeName(to)} (${reason}). Service addresses stay the same; \`ncl workloads ps\` shows them.`,
    ).catch(() => undefined);
    log.info('Workloads moved', { agentGroupId: u.agentGroupId, from, to, moved, reason });
  }
  return moved;
}

/**
 * Remove a stack's containers and volumes on one node, and on a worker its
 * folder there (an old copy). Central's folder stays: the copy that remains
 * is deployed from it.
 */
async function removeCopy(w: Workload): Promise<void> {
  await compose(w, ['down', '--volumes', '--remove-orphans'], 300_000);
  if (w.node !== LOCAL_NODE) await callWorker(w.node, 'rmdir', { dir: w.id });
}

/**
 * A worker that links again may still hold copies of stacks that moved away
 * while it was unreachable: remove them there (containers, volumes, folder).
 */
export async function removeLeftCopies(machineId: string): Promise<void> {
  for (const w of await listWorkloads({ includeDeleted: true })) {
    if (!w.leftOn.includes(machineId)) continue;
    const rest = w.leftOn.filter((n) => n !== machineId);
    if (w.node === machineId && w.state !== 'deleted') {
      await updateWorkload(w.id, { leftOn: rest });
      continue;
    }
    // Deleted since, with its files: nothing here to drive Compose there with (the worker checks every file).
    if (!fs.existsSync(path.join(workDir(w.id), 'stack.yml'))) {
      log.warn('Old copy of a deleted workload left on a worker: remove it there', { workloadId: w.id, machineId });
      await updateWorkload(w.id, { leftOn: rest });
      continue;
    }
    log.info('Removing an old copy of a workload from a worker', { workloadId: w.id, machineId });
    try {
      await removeCopy({ ...w, node: machineId });
      await updateWorkload(w.id, { leftOn: rest });
    } catch (err) {
      log.warn('Old copy not removed', { workloadId: w.id, machineId, err: String(err).slice(0, 300) });
    }
  }
}

// ── the loop ──────────────────────────────────────────────────────────────────

const lost = (m: Member | null | undefined, now: number): boolean =>
  !m || m.state === 'revoked' || (!isLinked(m.id) && !isHealthy(m, now));

/** Every minute: track hot workers, handle lost ones; hourly: rebalance and consolidate. */
export async function scalingSweep(now = Date.now()): Promise<void> {
  const members = await listMembers();
  for (const m of members) {
    const h = m.health;
    const hot = !!h && h.memTotalMb > 0 && h.memUsedMb / h.memTotalMb > HOT_RATIO && isHealthy(m, now);
    if (!hot) hotSince.delete(m.id);
    else if (!hotSince.has(m.id)) hotSince.set(m.id, now);
  }
  await handleLost(members, now);
  if (!autoMovesOn() || now - lastHourly < HOURLY_MS) return;
  lastHourly = now;
  const workloads = await listWorkloads();
  const pins = new Map<string, boolean>();
  for (const a of new Set(workloads.map((w) => w.agentGroupId))) pins.set(a, (await pinFor(a)) !== null);
  // Sized at each worker's share (other software's recent peak counted, members.ts availableOn).
  const rooms = await workerRooms(undefined, undefined, { optedIn: true });
  const plans = planMoves(unitsOf(workloads.filter((w) => w.lostAt === null)), rooms, {
    now,
    traffic: trafficAt,
    pinned: (a) => pins.get(a) === true,
    centralOnly,
    hot: (id) => (hotSince.get(id) ?? now) <= now - HOT_FOR_MS,
  });
  for (const p of plans)
    await moveUnit(p.unit, p.to, p.reason, now).catch((err) => log.warn('Workload move failed', { err: String(err) }));
  // Idle workers: usable, nothing placed.
  const after = await listWorkloads();
  for (const r of rooms) {
    const empty = !after.some((w) => w.node === r.machine.id);
    if (!empty) idleSince.delete(r.machine.id);
    else if (!idleSince.has(r.machine.id)) {
      idleSince.set(r.machine.id, now);
      log.info('Worker idle', { machineId: r.machine.id, name: r.machine.name });
    }
  }
}
let lastHourly = 0;

/** Since when a worker has had nothing placed on it (hourly check), or null. */
export const idleFrom = (machineId: string): number | null => idleSince.get(machineId) ?? null;

async function handleLost(members: Member[], now: number): Promise<void> {
  const byId = new Map(members.map((m) => [m.id, m]));
  for (const w of await listWorkloads()) {
    if (w.node === LOCAL_NODE || (w.state !== 'running' && w.state !== 'stopped' && w.state !== 'failed')) continue;
    const m = byId.get(w.node);
    if (!lost(m, now)) {
      if (w.lostAt !== null) await updateWorkload(w.id, { lostAt: null, restoreAskedAt: null });
      continue;
    }
    const since = w.lostAt ?? now;
    if (w.lostAt === null) {
      await updateWorkload(w.id, { lostAt: now });
      log.warn('Workload worker lost', { workloadId: w.id, node: w.node });
    }
    if ((await pinFor(w.agentGroupId)) !== null) continue;
    if (!hasData(w)) {
      // Nothing to lose: start it elsewhere now.
      const p = await placeWorkload(w.agentGroupId, w.stack.total).catch(() => null);
      if (!p || p.node === w.node) continue;
      const u: Unit = { agentGroupId: w.agentGroupId, node: w.node, stacks: [w], memoryMb: w.approvedMemoryMb };
      await moveUnit(u, p.node, `${await nodeName(w.node)} stopped answering`, now);
      continue;
    }
    if (now - since < LOST_WAIT_MS || w.restoreAskedAt !== null) continue;
    const b = listBackups(w.id)[0];
    await updateWorkload(w.id, { restoreAskedAt: now });
    if (!b) {
      await notifyWorkloadAgent(
        w.agentGroupId,
        `[System] The worker running "${w.name}" stopped answering, and it has no backup to restore elsewhere. It returns when the worker does.`,
      ).catch(() => undefined);
      continue;
    }
    const mins = Math.round((now - since) / MIN);
    await requestSessionlessApproval({
      action: RESTORE_ACTION,
      payload: { workloadId: w.id, stamp: b.stamp, node: w.node },
      title: `Restore ${w.name} elsewhere`,
      question:
        `"${w.name}" (agent ${w.agentGroupId}) runs on ${m?.name ?? w.node}, which stopped answering ${mins} min ago.\n` +
        `Restore it on another node from the backup of ${b.at}? Changes since then are lost; ` +
        `if the worker comes back, its copy is removed.`,
    }).catch((err) => log.warn('Restore card not raised', { workloadId: w.id, err: String(err) }));
  }
}

registerSessionlessApprovalHandler(RESTORE_ACTION, async ({ payload, outcome, userId }) => {
  if (outcome !== 'approve') return;
  const w = await getWorkload(String(payload.workloadId ?? ''));
  if (!w || w.node !== payload.node || w.state === 'deleted') return;
  if (!lost(await getMember(w.node), Date.now())) {
    await updateWorkload(w.id, { lostAt: null, restoreAskedAt: null });
    return;
  }
  const p = await placeWorkload(w.agentGroupId, w.stack.total);
  audit({
    type: 'workload.restore-elsewhere',
    actor: `human:${userId}`,
    effect: 'allow',
    detail: { workload: w.id, to: p.node },
  });
  const u: Unit = { agentGroupId: w.agentGroupId, node: w.node, stacks: [w], memoryMb: w.approvedMemoryMb };
  await moveUnit(
    u,
    p.node,
    `restored from the backup of ${String(payload.stamp)} after ${await nodeName(w.node)} stopped answering`,
  );
});

export function __resetMovesForTest(): void {
  hotSince.clear();
  idleSince.clear();
  lastHourly = 0;
}
