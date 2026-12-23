/**
 * Reaching a workload that runs on a worker. A workload's
 * service address (198.18.x.y) exists on its worker only; central's `/apps/`
 * proxy, its WebSocket relay and the egress filter (an agent's own stack)
 * ask here first, and get a stream over the worker's link instead of a TCP
 * connection from this host. The workloads module registers the lookup, so
 * the gateway and the filter do not import it.
 */
import type { Duplex } from 'stream';

/** For an address on a worker: a function opening a stream to it; null when it is not one. */
export type TunnelLookup = (host: string, port: number) => Promise<(() => Duplex) | null>;

const lookups: TunnelLookup[] = [];

export function registerWorkloadTunnel(fn: TunnelLookup): void {
  lookups.push(fn);
}

export async function workloadTunnel(host: string, port: number): Promise<(() => Duplex) | null> {
  for (const fn of lookups) {
    const open = await fn(host, port).catch(() => null);
    if (open) return open;
  }
  return null;
}

export function __resetWorkloadTunnelsForTest(): void {
  lookups.length = 0;
  wakers.length = 0;
  starters.length = 0;
  downs.length = 0;
}

/**
 * Is the stack at this address starting up after a sleep? The gateway's
 * /apps/ proxy (gateway/paths.ts) shows a short wait page meanwhile. A string
 * is the reason to show on that page (registered by modules/workloads/index.ts).
 */
export type WakingLookup = (host: string) => Promise<boolean | string>;
const wakers: WakingLookup[] = [];

/**
 * Did the stack at this address just wake (it may not listen yet)? A refused
 * connection then reads as "starting", not "not answering".
 */
export type StartingLookup = (host: string) => Promise<boolean | string>;
const starters: StartingLookup[] = [];
export function registerWorkloadStarting(fn: StartingLookup): void {
  starters.push(fn);
}
/** False, or what the starting page says (true: nothing more to say). */
export async function workloadJustStarted(host: string): Promise<boolean | string> {
  for (const fn of starters) {
    const v = await fn(host).catch(() => false);
    if (v) return v;
  }
  return false;
}

/** Did the stack at this address fail to wake a moment ago (no room, or it failed)? Then the proxy says so. */
export type DownLookup = (host: string) => Promise<boolean | string>;
const downs: DownLookup[] = [];
export function registerWorkloadDown(fn: DownLookup): void {
  downs.push(fn);
}
/** False, or why it could not start (true: no reason known). */
export async function workloadDown(host: string): Promise<boolean | string> {
  for (const fn of downs) {
    const v = await fn(host).catch(() => false);
    if (v) return v;
  }
  return false;
}

export function registerWorkloadWaking(fn: WakingLookup): void {
  wakers.push(fn);
}

export async function workloadWaking(host: string): Promise<boolean | string> {
  for (const fn of wakers) {
    const waking = await fn(host).catch(() => false);
    if (waking) return waking;
  }
  return false;
}
