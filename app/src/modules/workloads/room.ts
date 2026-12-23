/**
 * Who holds a share of the memory (and CPU) workloads may use: a stack that
 * runs, is being deployed or started, or sleeps (sleep.ts: it must be able to
 * wake). A stack stopped by hand, failed or expired holds nothing, so it
 * blocks no one; starting it again needs room at that moment.
 *
 * Two ceilings, the same rule: this host's slice (MemoryMax, for stacks on
 * this host) and each agent's quota (all its stacks, any node). Workers keep
 * their own accounting (placement.ts workerRooms, control.ts roomShortfall).
 *
 * Every path that makes a stack run (deploy, start, wake, a move put back)
 * goes through withRoomToRun: the check and the reservation are one step
 * under one lock, so two starts at once cannot both take the last room. The
 * reservation is in memory until the start settles; by then the row's state
 * says whether the stack holds its share.
 */
import { LOCAL_NODE, sliceStatus } from './docker.js';
import { listWorkloads, quotaFor, type Workload } from './store.js';

export type Sized = Pick<Workload, 'agentGroupId' | 'name' | 'node' | 'approvedMemoryMb' | 'approvedCpus'>;

/** A stack's key: its agent and name (unique among stacks not deleted), so a first deploy has one before its row. */
const keyOf = (w: Pick<Workload, 'agentGroupId' | 'name'>): string => `${w.agentGroupId}\0${w.name}`;

/** Does this stack hold its share now? Running, deploying, or asleep. Pure. */
export const holdsRoom = (w: Pick<Workload, 'state' | 'asleepAt'>): boolean =>
  w.state === 'running' || w.state === 'deploying' || (w.state === 'stopped' && w.asleepAt !== null);

/** Starts in progress: their share, held until the start settles. */
const starting = new Map<string, Sized>();

let queue: Promise<void> = Promise.resolve();
/** One check-and-reserve at a time (NanoClaw is one process). */
async function locked<T>(fn: () => Promise<T>): Promise<T> {
  const prev = queue;
  let release!: () => void;
  queue = new Promise<void>((r) => (release = r));
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * The stacks holding a share now, `except` left out: rows that hold one, and
 * starts in progress. Each stack counted once.
 */
export async function holders(except?: Pick<Workload, 'agentGroupId' | 'name'>): Promise<Sized[]> {
  const out = new Map<string, Sized>();
  for (const w of await listWorkloads()) if (holdsRoom(w)) out.set(keyOf(w), w);
  for (const [k, w] of starting) out.set(k, w);
  if (except) out.delete(keyOf(except));
  return [...out.values()];
}

const sum = (ws: Sized[], k: 'approvedMemoryMb' | 'approvedCpus'): number => ws.reduce((a, w) => a + w[k], 0);
const round = (n: number): number => Math.round(n * 100) / 100;

/** The refusal for a start that does not fit. Pure. */
export function noRoom(name: string, freeMb: number, needMb: number, whose: 'host' | 'agent'): string {
  const free = Math.max(0, freeMb);
  return whose === 'host'
    ? `not enough workload memory to start ${name}: ${free} MB free, needs ${needMb} MB; stop another app or ask an owner`
    : `not enough of this agent's workload quota to start ${name}: ${free} MB free, needs ${needMb} MB; stop another of its apps or ask an owner`;
}

/**
 * Would this stack fit, with everything else that holds a share? Throws the
 * refusal. `memoryMb` is what it will hold (its approved size by default).
 */
export async function assertRoom(w: Sized, memoryMb = w.approvedMemoryMb, cpus = w.approvedCpus): Promise<void> {
  const others = await holders(w);
  const q = await quotaFor(w.agentGroupId);
  const mine = others.filter((o) => o.agentGroupId === w.agentGroupId);
  const freeQuota = q.memoryMb - sum(mine, 'approvedMemoryMb');
  if (memoryMb > freeQuota) throw new Error(noRoom(w.name, freeQuota, memoryMb, 'agent'));
  const freeCpus = round(q.cpus - sum(mine, 'approvedCpus'));
  if (cpus > freeCpus + 1e-9)
    throw new Error(
      `not enough of this agent's workload quota to start ${w.name}: ${Math.max(0, freeCpus)} CPUs free, needs ${cpus}; stop another of its apps or ask an owner`,
    );
  if (w.node !== LOCAL_NODE) return;
  const slice = await sliceStatus();
  if (!slice.ok) throw new Error(slice.reason);
  const free =
    slice.memoryMaxMb -
    sum(
      others.filter((o) => o.node === LOCAL_NODE),
      'approvedMemoryMb',
    );
  if (memoryMb > free) throw new Error(noRoom(w.name, free, memoryMb, 'host'));
}

/**
 * Check there is room for `w` and reserve it, then run `start`; the
 * reservation goes when `start` settles. A stack already reserved (a start
 * inside a start) is not counted twice.
 */
export async function withRoomToRun<T>(w: Sized, start: () => Promise<T>): Promise<T> {
  const k = keyOf(w);
  if (starting.has(k)) return start();
  await locked(async () => {
    await assertRoom(w);
    starting.set(k, { ...w });
  });
  try {
    return await start();
  } finally {
    starting.delete(k);
  }
}

/** Is a start of this stack in progress (its row may still say stopped or failed)? */
export const isStarting = (w: Pick<Workload, 'agentGroupId' | 'name'>): boolean => starting.has(keyOf(w));

export function __resetRoomForTest(): void {
  starting.clear();
  queue = Promise.resolve();
}
