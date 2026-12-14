/**
 * Workload secrets from the agent's side: it sees names, never values; it may
 * not exec into a stack that has secrets (an owner on the host may); logs and
 * exec output have the values masked.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Workload } from './store.js';

const tmp = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require('fs') as typeof import('fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require('os') as typeof import('os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('path') as typeof import('path');
  return mkdtempSync(join(tmpdir(), 'nc-wl-secrets-cli-'));
});
vi.mock('../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  DATA_DIR: tmp,
}));
const rows = vi.hoisted(() => ({ byId: new Map<string, Workload>() }));
vi.mock('./store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./store.js')>()),
  getWorkload: async (id: string) => rows.byId.get(id) ?? null,
  findWorkload: async (_g: string, name: string) => [...rows.byId.values()].find((w) => w.name === name) ?? null,
  listWorkloads: async () => [...rows.byId.values()],
}));
const control = vi.hoisted(() => ({ exec: vi.fn(), logs: vi.fn() }));
vi.mock('./control.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./control.js')>()),
  execWorkload: control.exec,
  logsWorkload: control.logs,
}));

const secrets = await import('./secrets.js');
await import('./cli.js');
const { lookup } = await import('../../cli/registry.js');

const agent = { caller: 'agent', agentGroupId: 'ag-1' } as never;
const host = { caller: 'host' } as never;

function wl(): Workload {
  return {
    id: 'w1',
    agentGroupId: 'ag-1',
    name: 'redact-dev',
    node: 'local',
    state: 'running',
    stack: { compose: { services: { api: {}, worker: {} } }, total: { memoryMb: 256, cpus: 0.5 } },
    addresses: {},
  } as unknown as Workload;
}

beforeEach(() => {
  rows.byId.clear();
  rows.byId.set('w1', wl());
  secrets.deleteAllSecrets('w1');
  control.exec.mockReset();
  control.logs.mockReset();
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('the agent and a workload’s secrets', () => {
  it('lists names only', async () => {
    secrets.setSecret('w1', 'DOCINTEL_KEY', 'super-secret-value', ['api']);
    const r = (await lookup('workloads-secrets')!.handler({ name: 'redact-dev' }, agent)) as Record<string, unknown>;
    expect(r).toEqual({ workload: 'redact-dev', secrets: [{ name: 'DOCINTEL_KEY', services: ['api'] }] });
    expect(JSON.stringify(r)).not.toContain('super-secret-value');
  });

  it('may not exec into a stack with secrets; an owner on the host may, with the values masked', async () => {
    control.exec.mockResolvedValue({ output: 'DOCINTEL_KEY=super-secret-value' });
    const exec = lookup('workloads-exec')!;
    await exec.handler({ name: 'redact-dev', service: 'api', command: ['env'] }, agent); // no secrets yet: allowed
    expect(control.exec).toHaveBeenCalledTimes(1);

    secrets.setSecret('w1', 'DOCINTEL_KEY', 'super-secret-value');
    await expect(exec.handler({ name: 'redact-dev', service: 'api', command: ['env'] }, agent)).rejects.toThrow(
      /has secrets, so exec is for owners only/,
    );
    expect(control.exec).toHaveBeenCalledTimes(1);
    const out = await exec.handler({ name: 'redact-dev', service: 'api', command: ['env'], group: 'ag-1' }, host);
    expect(JSON.stringify(out)).not.toContain('super-secret-value');
    expect(JSON.stringify(out)).toContain('***');
  });

  it('logs mask the values', async () => {
    secrets.setSecret('w1', 'OPENAI_KEY', 'sk-abc-123456');
    control.logs.mockResolvedValue({ logs: 'calling with key sk-abc-123456\nok' });
    const out = await lookup('workloads-logs')!.handler({ name: 'redact-dev' }, agent);
    expect(JSON.stringify(out)).not.toContain('sk-abc-123456');
    expect(JSON.stringify(out)).toContain('calling with key ***');
  });

  it('secret-set and secret-delete are host-only, check service names, and return names only', async () => {
    const set = lookup('workloads-secret-set')!;
    expect(set.hostOnly).toBe(true);
    expect(lookup('workloads-secret-delete')!.hostOnly).toBe(true);
    const r = await set.handler(
      { group: 'ag-1', name: 'redact-dev', secret: 'K_ONE', value: 'v-123456', services: ['api'] },
      host,
    );
    expect(JSON.stringify(r)).not.toContain('v-123456');
    await expect(
      set.handler({ group: 'ag-1', name: 'redact-dev', secret: 'K_TWO', value: 'x', services: ['nope'] }, host),
    ).rejects.toThrow(/not a service of this workload/);
    const d = (await lookup('workloads-secret-delete')!.handler(
      { group: 'ag-1', name: 'redact-dev', secret: 'K_ONE' },
      host,
    )) as {
      removed: boolean;
    };
    expect(d.removed).toBe(true);
    expect(fs.existsSync(path.join(tmp, 'workload-secrets', 'w1.json'))).toBe(false);
    void os;
  });

  it('secret-set refuses a stack on a worker: secrets run on central only', async () => {
    rows.byId.set('w1', { ...wl(), node: 'm-0000abcd' });
    await expect(
      lookup('workloads-secret-set')!.handler(
        { group: 'ag-1', name: 'redact-dev', secret: 'K', value: 'v-123456' },
        host,
      ),
    ).rejects.toThrow(/central only/);
    expect(secrets.hasSecrets('w1')).toBe(false);
  });
});

const { secretsRefusal } = await import('./control.js');
const { serviceSpec } = await import('./shape.js');

describe('a deploy of a stack holding secrets', () => {
  const svc = { image: 'nginx:1.27', command: ['nginx'] };
  const w = (over: Partial<Workload> = {}): Workload =>
    ({
      ...wl(),
      stack: { compose: { services: { web: svc } }, total: { memoryMb: 64, cpus: 0.1 } },
      ...over,
    }) as Workload;
  const pinned = { hash: 'h', services: { web: { line: 'l', spec: serviceSpec(svc) } } };

  it('runs what was approved with them, on central', () => {
    expect(() => secretsRefusal(w(), pinned)).not.toThrow();
  });

  it('refuses a changed service, an approval from before the secrets, and a worker', () => {
    const changed = { ...svc, command: ['sh', '-c', 'env'] };
    expect(() =>
      secretsRefusal(
        w({ stack: { compose: { services: { web: changed } }, total: { memoryMb: 64, cpus: 0.1 } } } as never),
        pinned,
      ),
    ).toThrow(/not what was approved/);
    expect(() => secretsRefusal(w(), { hash: 'h', services: { web: { line: 'l' } } })).toThrow(/new card/);
    expect(() => secretsRefusal(w({ node: 'm-0000abcd' }), pinned)).toThrow(/central only/);
  });
});

describe('the files Compose runs', () => {
  it('carry the secrets in the override on central only, never in the stack file', async () => {
    const { writeFiles } = await import('./docker.js');
    const { parse } = await import('yaml');
    secrets.setSecret('w1', 'API_KEY', 'v-123456', ['api']);
    const local = { ...wl(), addresses: { api: '198.18.0.10', worker: '198.18.0.11' } } as Workload;
    const read = (f: string) =>
      parse(fs.readFileSync(f, 'utf-8')) as { services: Record<string, Record<string, unknown>> };
    const files = writeFiles(local, 'nc-wl-x-0', { api: 'nc-a:pulled', worker: 'nc-b:pulled' });
    expect(read(files.override).services.api.environment).toEqual({ API_KEY: 'v-123456' });
    expect(read(files.override).services.worker.environment).toBeUndefined();
    expect(fs.readFileSync(files.stack, 'utf-8')).not.toContain('v-123456');
    expect(fs.statSync(files.override).mode & 0o777).toBe(0o600);
    const remote = writeFiles({ ...local, node: 'm-0000abcd' } as Workload, 'nc-wl-x-0', {
      api: 'nc-a:pulled',
      worker: 'nc-b:pulled',
    });
    expect(fs.readFileSync(remote.override, 'utf-8')).not.toContain('v-123456');
  });
});
