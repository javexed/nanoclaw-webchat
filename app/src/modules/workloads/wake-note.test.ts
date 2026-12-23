/** The starting page's line: the wake's stage and time, services up while they start, and failure reasons. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Workload } from './store.js';

const s = vi.hoisted(() => ({
  progress: null as null | { stage: 'room' | 'services' | 'app'; since: number },
  failure: null as null | 'room' | 'slow' | 'error',
  ps: '' as string,
  psCalls: 0,
  psFails: false,
}));
vi.mock('./sleep.js', async (orig) => ({
  ...(await orig<typeof import('./sleep.js')>()),
  wakeProgress: () => s.progress,
  wakeFailure: () => s.failure,
}));
vi.mock('./docker.js', async (orig) => ({
  ...(await orig<typeof import('./docker.js')>()),
  compose: async () => {
    s.psCalls++;
    if (s.psFails) throw new Error('docker down');
    return s.ps;
  },
}));

const { __resetWakeNoteForTest, failureNote, wakeNote } = await import('./wake-note.js');

const w = { id: 'w1', addresses: { web: '198.18.1.10', db: '198.18.1.11', api: '198.18.1.12' } } as unknown as Workload;
const NOW = 1_000_000;

describe('wake note', () => {
  beforeEach(() => {
    __resetWakeNoteForTest();
    Object.assign(s, { progress: null, failure: null, ps: '', psCalls: 0, psFails: false });
  });

  it('says plain Starting… when nothing is known', async () => {
    expect(await wakeNote(w, NOW)).toBe('Starting…');
  });

  it('names the stage and the seconds since the wake began', async () => {
    s.progress = { stage: 'room', since: NOW - 3_000 };
    expect(await wakeNote(w, NOW)).toBe('Starting… · waiting for memory · 3 s');
    s.progress = { stage: 'app', since: NOW - 41_400 };
    expect(await wakeNote(w, NOW)).toBe('Starting… · waiting for the app · 41 s');
  });

  it('counts running services while they start, reading them at most every 2 s', async () => {
    s.progress = { stage: 'services', since: NOW - 8_000 };
    s.ps =
      '{"Service":"web","State":"running"}\n{"Service":"db","State":"running"}\n{"Service":"api","State":"created"}';
    expect(await wakeNote(w, NOW)).toBe('Starting… · services 2 of 3 · 8 s');
    expect(await wakeNote(w, NOW + 1_000)).toBe('Starting… · services 2 of 3 · 9 s');
    expect(s.psCalls).toBe(1);
  });

  it('leaves the count out when docker cannot say', async () => {
    s.progress = { stage: 'services', since: NOW };
    s.psFails = true;
    expect(await wakeNote(w, NOW)).toBe('Starting… · 0 s');
  });

  it('gives a short reason for a failed wake', () => {
    expect(failureNote(w)).toBeNull();
    s.failure = 'room';
    expect(failureNote(w)).toBe('Not enough memory to start this app right now.');
    s.failure = 'error';
    expect(failureNote(w)).toMatch(/agent has been told/);
  });
});
