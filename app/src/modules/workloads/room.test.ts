/**
 * Who holds workload memory (room.ts), against a real database with Docker
 * stood in: running, deploying and asleep stacks hold their approved size;
 * stopped and failed ones hold nothing; every way back to running checks for
 * room at that moment, and two starts at once cannot both take the last room.
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const GROUPS = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-room-'));
const DIR = path.join(GROUPS, 'g1');
const D1 = `sha256:${'1'.repeat(64)}`;

const calls = vi.hoisted(() => ({
  compose: [] as string[][],
  sliceMb: 1024,
  /** Held open while set: a start that is in Docker's hands. */
  gate: null as null | Promise<void>,
}));

vi.mock('../../config.js', async (orig) => ({
  ...(await orig<typeof import('../../config.js')>()),
  GROUPS_DIR: GROUPS,
}));
vi.mock('../../db/agent-groups.js', () => ({
  getAgentGroup: async (id: string) =>
    id === 'ag-1' || id === 'ag-2' ? { id, folder: 'g1', name: id.toUpperCase() } : undefined,
}));
vi.mock('./notify.js', () => ({ notifyWorkloadAgent: async () => undefined }));
vi.mock('./docker.js', async (orig) => {
  const real = await orig<typeof import('./docker.js')>();
  return {
    ...real,
    compose: async (_w: unknown, args: string[]) => {
      if (args[0] === 'images') return 'sha256:aaa';
      calls.compose.push(args);
      if (args[0] === 'up' || args[0] === 'start') await calls.gate;
      return '';
    },
    pullHere: async () => undefined,
    ensureNetwork: async (i: number) => `net-${i}`,
    joinAgentContainers: async () => 0,
    pruneOldImages: async () => undefined,
    refuseReservedImageLabels: async () => undefined,
    sliceStatus: async () => ({ ok: true, memoryMaxMb: calls.sliceMb }),
  };
});
vi.mock('./backup.js', async (orig) => ({
  ...(await orig<typeof import('./backup.js')>()),
  listBackups: () => [{ stamp: 's1', at: '', volumes: [] }],
  restoreVolumes: async () => [],
}));

const { closeDb, getDb, initTestDb } = await import('../../db/connection.js');
const { runMigrations } = await import('../../db/migrations/index.js');
const control = await import('./control.js');
const sleep = await import('./sleep.js');
const room = await import('./room.js');
const { __setPreflightForTest } = await import('./preflight.js');
const { workDir } = await import('./docker.js');
const { findWorkload, listWorkloads, setQuota, updateWorkload } = await import('./store.js');

const ids = new Set<string>();

beforeEach(async () => {
  await initTestDb();
  await runMigrations(getDb());
  vi.stubEnv('NANOCLAW_WORKLOADS', '1');
  __setPreflightForTest({ ok: true, reason: '', isolationOpen: false, at: Date.now() });
  control.__setResolverForTest(async () => D1);
  calls.compose = [];
  calls.sliceMb = 1024;
  calls.gate = null;
  sleep.__resetSleepForTest();
  room.__resetRoomForTest();
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
});
afterEach(async () => {
  for (const w of await listWorkloads({ includeDeleted: true })) ids.add(w.id);
  await closeDb();
  vi.unstubAllEnvs();
  __setPreflightForTest(null);
  control.__setResolverForTest(null);
});
afterAll(() => {
  for (const id of ids) fs.rmSync(workDir(id), { recursive: true, force: true });
  fs.rmSync(GROUPS, { recursive: true, force: true });
});

/** A stack of one service holding `mb` MB, deployed for `agent` under an owner's card. */
async function up(name: string, mb = 512, agent = 'ag-1') {
  const file = `${name}.yml`;
  fs.writeFileSync(
    path.join(DIR, file),
    `services:\n  web:\n    image: nginx:1.27\n    deploy: { resources: { limits: { memory: ${mb}M, cpus: "0.25" } } }\n`,
  );
  const c = await control.checkWorkload(agent, name, file);
  return control.upWorkload(agent, name, file, `agent:${agent}`, control.approvalPin(c));
}
const asleep = async (name: string, agent = 'ag-1') =>
  updateWorkload((await findWorkload(agent, name))!.id, { state: 'stopped', asleepAt: Date.now() });
const msg = (name: string, free: number, need: number) =>
  `not enough workload memory to start ${name}: ${free} MB free, needs ${need} MB; stop another app or ask an owner`;

describe('who holds workload memory', () => {
  it('running, deploying and asleep stacks hold; stopped and failed ones do not', () => {
    expect(room.holdsRoom({ state: 'running', asleepAt: null })).toBe(true);
    expect(room.holdsRoom({ state: 'deploying', asleepAt: null })).toBe(true);
    expect(room.holdsRoom({ state: 'stopped', asleepAt: 1 })).toBe(true);
    expect(room.holdsRoom({ state: 'stopped', asleepAt: null })).toBe(false);
    expect(room.holdsRoom({ state: 'failed', asleepAt: null })).toBe(false);
    expect(room.holdsRoom({ state: 'deleted', asleepAt: null })).toBe(false);
  });

  it('a stack stopped by hand does not count: a new one fits in its place', async () => {
    await up('aa', 768);
    await expect(up('bb', 512)).rejects.toThrow(msg('bb', 256, 512));
    await control.stopWorkload('ag-1', 'aa');
    expect((await up('bb', 512)).state).toBe('running');
  });

  it('a failed stack does not count', async () => {
    const a = await up('aa', 768);
    await updateWorkload(a.id, { state: 'failed' });
    expect((await up('bb', 512)).state).toBe('running');
  });

  it('an asleep stack still counts, so it can wake', async () => {
    await up('aa', 768);
    await asleep('aa');
    await expect(up('bb', 512)).rejects.toThrow(msg('bb', 256, 512));
  });
});

describe('every way back to running checks for room then', () => {
  it('start: refused with the room left and what it needs; it stays stopped', async () => {
    await up('aa', 512);
    await control.stopWorkload('ag-1', 'aa');
    await up('bb', 768);
    await expect(control.startWorkload('ag-1', 'aa')).rejects.toThrow(msg('aa', 256, 512));
    expect((await findWorkload('ag-1', 'aa'))!.state).toBe('stopped');
    await control.stopWorkload('ag-1', 'bb');
    expect((await control.startWorkload('ag-1', 'aa')).state).toBe('running');
  });

  it('redeploy of a stopped stack: refused the same way', async () => {
    await up('aa', 512);
    await control.stopWorkload('ag-1', 'aa');
    await up('bb', 768);
    await expect(control.redeployWorkload('ag-1', 'aa', 'aa.yml')).rejects.toThrow(msg('aa', 256, 512));
    await expect(control.redeployApproved('ag-1', 'aa')).rejects.toThrow(msg('aa', 256, 512));
    expect((await findWorkload('ag-1', 'aa'))!.state).toBe('stopped');
  });

  it('a stack brought up from a backup elsewhere (a move, a restore): refused when full', async () => {
    const a = await up('aa', 512);
    await control.stopWorkload('ag-1', 'aa');
    await up('bb', 768);
    const w = (await findWorkload('ag-1', 'aa'))!;
    await expect(control.deployOnNode(w, { restore: 's1', start: true })).rejects.toThrow(msg('aa', 256, 512));
    // Left stopped, it needs no room.
    expect((await control.deployOnNode(w, { restore: 's1', start: false })).state).toBe('stopped');
    expect(a.id).toBe(w.id);
  });

  it('a wake with no room: left asleep with the reason, the agent’s start says it, a later wake retries', async () => {
    await up('aa', 512);
    await asleep('aa');
    await up('bb', 512);
    calls.sliceMb = 768; // the ceiling shrank
    await sleep.wakeWorkload((await findWorkload('ag-1', 'aa'))!.id);
    const a = (await findWorkload('ag-1', 'aa'))!;
    expect([a.state, a.asleepAt !== null]).toEqual(['stopped', true]);
    expect(a.lastError).toBe(`did not wake: ${msg('aa', 256, 512)}`);
    expect(sleep.wakeFailed(a.id)).toBe(true);
    expect(await sleep.wakeOnUse(a.id)).toBe('failed');
    await expect(control.startWorkload('ag-1', 'aa')).rejects.toThrow(msg('aa', 256, 512));
    calls.sliceMb = 1024;
    expect((await control.startWorkload('ag-1', 'aa')).state).toBe('running');
  });

  it('two starts at once with room for one: one runs, the other is refused', async () => {
    await up('aa', 512);
    await up('bb', 512);
    await control.stopWorkload('ag-1', 'aa');
    await control.stopWorkload('ag-1', 'bb');
    await up('cc', 512);
    let open!: () => void;
    calls.gate = new Promise((r) => (open = r));
    const both = Promise.allSettled([control.startWorkload('ag-1', 'aa'), control.startWorkload('ag-1', 'bb')]);
    await new Promise((r) => setTimeout(r, 50));
    open();
    const [ra, rb] = await both;
    const states = [ra.status, rb.status].sort();
    expect(states).toEqual(['fulfilled', 'rejected']);
    const lost = (ra.status === 'rejected' ? ra : rb) as PromiseRejectedResult;
    expect(String(lost.reason.message)).toMatch(
      /^not enough workload memory to start (aa|bb): 0 MB free, needs 512 MB/,
    );
    const running = (await listWorkloads()).filter((w) => w.state === 'running').map((w) => w.name);
    expect(running).toHaveLength(2);
  });

  it('two first deploys at once with room for one: one runs, the other is refused, no row left holding', async () => {
    await up('cc', 512);
    let open!: () => void;
    calls.gate = new Promise((r) => (open = r));
    // Both pass the early check (nothing holds yet); the start's own check under the lock decides.
    const ca = await (async () => {
      fs.writeFileSync(path.join(DIR, 'aa.yml'), 'services:\n  web:\n    image: nginx:1.27\n');
      return control.checkWorkload('ag-1', 'aa', 'aa.yml');
    })();
    const cb = await (async () => {
      fs.writeFileSync(path.join(DIR, 'bb.yml'), 'services:\n  web:\n    image: nginx:1.27\n');
      return control.checkWorkload('ag-1', 'bb', 'bb.yml');
    })();
    const both = Promise.allSettled([
      control.upWorkload('ag-1', 'aa', 'aa.yml', 'agent:ag-1', control.approvalPin(ca)),
      control.upWorkload('ag-1', 'bb', 'bb.yml', 'agent:ag-1', control.approvalPin(cb)),
    ]);
    await new Promise((r) => setTimeout(r, 50));
    open();
    expect((await both).map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((await listWorkloads()).map((w) => w.name).sort()).toHaveLength(2);
  });
});

describe("an agent's quota: the same rule", () => {
  it('stopped stacks hold none of it; a start beyond it is refused', async () => {
    calls.sliceMb = 8192;
    await setQuota('ag-1', { memoryMb: 1024, cpus: 2, diskGb: 20 });
    await up('aa', 768);
    await control.stopWorkload('ag-1', 'aa');
    await up('bb', 768);
    await expect(control.startWorkload('ag-1', 'aa')).rejects.toThrow(
      "not enough of this agent's workload quota to start aa: 256 MB free, needs 768 MB; stop another of its apps or ask an owner",
    );
    // Another agent's stacks are not in it.
    expect((await up('xx', 512, 'ag-2')).state).toBe('running');
  });
});

describe('workloads-slice.sh --memory', () => {
  const script = fileURLToPath(new URL('../../../deploy/workloads-slice.sh', import.meta.url));
  const print = (memory: string) =>
    execFileSync('bash', [script, '--name', 'nanoclaw-wl-test.slice', '--memory', memory, '--print'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  it('takes a share of the host (MemoryHigh a tenth below) or a size', () => {
    expect(print('40%')).toMatch(/^MemoryHigh=36%\nMemoryMax=40%$/m);
    expect(print('8G')).toMatch(/^MemoryHigh=7372M\nMemoryMax=8G$/m);
    expect(print('12288M')).toMatch(/^MemoryHigh=11059M\nMemoryMax=12288M$/m);
  });

  it('reads a leading zero as decimal, never octal, and writes nothing half-computed', () => {
    expect(print('08%')).toMatch(/^MemoryHigh=7%\nMemoryMax=8%$/m);
    expect(print('09%')).toMatch(/^MemoryHigh=8%\nMemoryMax=9%$/m);
    expect(print('0300M')).toMatch(/^MemoryHigh=270M\nMemoryMax=300M$/m);
    const withCpus = execFileSync(
      'bash',
      [script, '--name', 'nanoclaw-wl-test.slice', '--memory', '40%', '--cpus', '08', '--tasks', '0100', '--print'],
      { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    expect(withCpus).toMatch(/^TasksMax=100\nCPUQuota=800%$/m);
  });

  it('refuses a share outside 5–99% and anything else', () => {
    for (const bad of ['3%', '100%', '8g', '40 %', '-1G', '128M'])
      expect(() => print(bad), bad).toThrow(/--memory must/);
  });
});
