/**
 * What the "Starting…" page says while a sleeping app wakes (sleep.ts), and
 * why it could not start: short lines for whoever opened the app. The page
 * reloads every 3 s, so each answer is the state at that moment.
 */
import { parsePs } from './control.js';
import { compose } from './docker.js';
import { wakeFailure, wakeProgress, type WakeFailure } from './sleep.js';
import type { Workload } from './store.js';

/** Services running out of all, per stack; read at most every COUNT_MS. */
const COUNT_MS = 2_000;
const counts = new Map<string, { at: number; up: number; total: number } | { at: number; failed: true }>();

async function serviceCount(w: Workload, now: number): Promise<{ up: number; total: number } | null> {
  const hit = counts.get(w.id);
  if (hit && now - hit.at < COUNT_MS) return 'failed' in hit ? null : hit;
  try {
    const rows = parsePs(await compose(w, ['ps', '--all', '--format', 'json'], 10_000));
    const total = Math.max(rows.length, Object.keys(w.addresses ?? {}).length);
    const up = rows.filter((r) => String(r.State ?? '').toLowerCase() === 'running').length;
    if (!total) throw new Error('no services');
    counts.set(w.id, { at: now, up, total });
    return { up, total };
  } catch {
    counts.set(w.id, { at: now, failed: true });
    return null;
  }
}

/** "Starting… · services 2 of 3 · 14 s"; plain "Starting…" when nothing more is known. Never throws. */
export async function wakeNote(w: Workload, now = Date.now()): Promise<string> {
  const p = wakeProgress(w.id, now);
  if (!p) return 'Starting…';
  const secs = ` · ${Math.max(0, Math.round((now - p.since) / 1000))} s`;
  if (p.stage === 'room') return `Starting… · waiting for memory${secs}`;
  if (p.stage === 'app') return `Starting… · waiting for the app${secs}`;
  const c = await serviceCount(w, now).catch(() => null);
  return `Starting…${c ? ` · services ${Math.min(c.up, c.total)} of ${c.total}` : ''}${secs}`;
}

/** Why a sleeping app could not start, for the page that says so. */
export const FAILURE_TEXT: Record<WakeFailure, string> = {
  room: 'Not enough memory to start this app right now.',
  slow: 'This app took too long to start.',
  error: 'This app could not start. Its agent has been told.',
};

/** The failure line for this stack, while its last wake counts as failed; null otherwise. */
export function failureNote(w: Pick<Workload, 'id'>, now = Date.now()): string | null {
  const f = wakeFailure(w.id, now);
  return f ? FAILURE_TEXT[f] : null;
}

export function __resetWakeNoteForTest(): void {
  counts.clear();
}
