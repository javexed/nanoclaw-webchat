/**
 * Stacks from before capabilities were dropped keep the ones they need
 * (carried-caps.ts), recorded once by a migration; a deleted workload's own
 * images go with it (docker.ts removeOwnImages).
 */
import fs from 'fs';

import { parse } from 'yaml';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, initTestDb } from '../../db/connection.js';
import { runMigrations } from '../../db/migrations/index.js';
import { isOldApproval } from './approval-upgrade.js';
import { CARRIED_CAPS, stillCarried, withCarried } from './carried-caps.js';
import { scanCarriedCaps } from './carried-scan.js';
import { builtImageName, pulledImageName, removeOwnImages, workDir, writeFiles } from './docker.js';
import { CAP_ADD_ALLOWED } from './policy.js';
import { getWorkload, insertWorkload, updateWorkload, type Workload } from './store.js';

const made: string[] = [];
afterAll(() => made.forEach((id) => fs.rmSync(workDir(id), { recursive: true, force: true })));

const stack = (services: Record<string, Record<string, unknown>>) => ({
  compose: { services },
  limits: Object.fromEntries(Object.keys(services).map((n) => [n, { memoryMb: 64, cpus: 0.1 }])),
  total: { memoryMb: 64 * Object.keys(services).length, cpus: 0.1 },
});

describe('the capabilities a carried-over service keeps', () => {
  it('are exactly those a stack may ask for, never more', () => {
    expect([...CARRIED_CAPS].sort()).toEqual([...CAP_ADD_ALLOWED].sort());
    expect(withCarried(undefined, false)).toBeUndefined();
    expect(withCarried(['KILL'], false)).toEqual(['KILL']);
    expect(withCarried(['KILL'], true)).toEqual([...CARRIED_CAPS]);
    const before = { db: { image: 'postgres:16' }, web: { image: 'nginx:1' } };
    expect(stillCarried(['db', 'web'], before, { web: { image: 'nginx:1' }, api: {} })).toEqual(['web']);
    // A new image, or a build in place of an image, is approved without them.
    expect(stillCarried(['db', 'web'], before, { db: { image: 'postgres:17' }, web: { image: 'nginx:1' } })).toEqual([
      'web',
    ]);
    expect(stillCarried(['web'], before, { web: { build: { context: '.' } } })).toEqual([]);
  });

  it('go into the file Compose runs from, for carried-over services only', () => {
    const w = {
      id: 'carried-test-1',
      agentGroupId: 'ag-c',
      name: 'old',
      node: 'local',
      addresses: { db: '198.18.0.10', api: '198.18.0.11' },
      stack: stack({ db: { image: 'postgres:16' }, api: { image: 'node:22', cap_add: ['NET_BIND_SERVICE'] } }),
      carriedCaps: ['db'],
    } as unknown as Workload;
    made.push(w.id);
    const files = writeFiles(w, 'net', { db: 'postgres:16@sha256:x', api: 'node:22@sha256:y' });
    const s = parse(fs.readFileSync(files.stack, 'utf8')) as { services: Record<string, Record<string, unknown>> };
    expect(s.services.db.cap_add).toEqual([...CARRIED_CAPS]);
    expect(s.services.api.cap_add).toEqual(['NET_BIND_SERVICE']);
    // The override still drops every capability first.
    const o = parse(fs.readFileSync(files.override, 'utf8')) as { services: Record<string, Record<string, unknown>> };
    expect(o.services.db.cap_drop).toEqual(['ALL']);
  });
});

describe('recording them from what Docker shows', () => {
  beforeEach(async () => {
    await initTestDb();
    await runMigrations(getDb());
  });
  afterEach(async () => closeDb());

  const make = (name: string, services: Record<string, Record<string, unknown>>) =>
    insertWorkload({
      agentGroupId: 'ag-1',
      name,
      composeText: '',
      stack: stack(services),
      addresses: {},
      expiresAt: null,
      createdBy: 'host',
      approvedShape: null,
    });
  // As a row from before the column: not checked.
  const unchecked = (id: string) => getDb().run('UPDATE workloads SET carried_caps = NULL WHERE id = ?', id);

  it('carries only services whose containers ran without cap_drop ALL, once', async () => {
    const old = await make('old', { web: {}, db: {}, cache: {} });
    const always = await make('always', { web: {} });
    const away = await make('away', { web: {} });
    const gone = await make('gone', { web: {} });
    for (const w of [old, always, away, gone]) await unchecked(w.id);
    await updateWorkload(gone.id, { state: 'deleted' });
    await getDb().run('UPDATE workloads SET carried_caps = NULL WHERE id = ?', gone.id);

    const capDrops = async (_node: string, project: string) => {
      if (project.endsWith('-old'))
        return new Map([
          ['web', false],
          ['db', false],
          ['cache', true],
        ]);
      if (project.endsWith('-always')) return new Map([['web', true]]);
      if (project.endsWith('-away')) return null;
      return new Map<string, boolean>();
    };
    expect(await scanCarriedCaps({ capDrops })).toBe(2);
    expect((await getWorkload(old.id))!.carriedCaps).toEqual(['db', 'web']);
    expect((await getWorkload(always.id))!.carriedCaps).toEqual([]);
    expect(
      (
        (await getDb().get('SELECT carried_caps FROM workloads WHERE id = ?', away.id)) as {
          carried_caps: string | null;
        }
      ).carried_caps,
    ).toBeNull();

    // Checked rows are never asked about again, an empty result included.
    const asked: string[] = [];
    await scanCarriedCaps({ capDrops: async (n, p) => (asked.push(p), capDrops(n, p)) });
    expect(asked.every((p) => p.endsWith('-away'))).toBe(true);
  });

  it('a stack made now, or one whose carried services all went, is never checked', async () => {
    const later = await make('new', { web: {} });
    const old = await make('old2', { web: {} });
    await updateWorkload(old.id, { carriedCaps: [] });
    const asked: string[] = [];
    await scanCarriedCaps({ capDrops: async (_n, p) => (asked.push(p), new Map([['web', false]])) });
    expect(asked).toEqual([]);
    expect((await getWorkload(later.id))!.carriedCaps).toEqual([]);
  });
});

describe('an approval in the old form', () => {
  it('is told apart from today’s', () => {
    expect(isOldApproval(JSON.stringify({ hash: 'abc', services: { web: 'web: image nginx' } }))).toBe(true);
    expect(isOldApproval(JSON.stringify({ hash: 'abc', services: { web: { line: 'x' } } }))).toBe(false);
    expect(isOldApproval('abc')).toBe(false);
    expect(isOldApproval(null)).toBe(false);
  });
});

describe('deleting a workload', () => {
  it('removes the images NanoClaw named for it, by exact name, tolerating ones in use or gone', async () => {
    const w = {
      agentGroupId: 'ag-1',
      name: 'notes',
      composeProject: 'nc-x-11111111-notes',
      stack: stack({ api: { build: { context: 'api' } }, db: { image: 'postgres:16' } }),
    };
    const here = new Set([
      builtImageName(w, 'api'),
      // From before built names were made unambiguous: still removed.
      'nc-x-11111111-notes-api:built',
      pulledImageName(w, 'db'),
      'postgres:16',
      'nc-x-11111111-notes-web-x:built',
    ]);
    const inUse = new Set([pulledImageName(w, 'db')]);
    const calls: string[][] = [];
    const removed = await removeOwnImages(w, async (args) => {
      calls.push(args);
      const ref = args.at(-1)!;
      if (args[1] === 'inspect') {
        if (!here.has(ref)) throw new Error('No such image');
        return 'sha256:1';
      }
      if (inUse.has(ref)) throw new Error('image is being used by a container');
      here.delete(ref);
      return '';
    });
    expect(removed).toEqual([builtImageName(w, 'api'), 'nc-x-11111111-notes-api:built']);
    expect(builtImageName(w, 'api')).toMatch(/^nc-x-11111111-notes-api-[a-f0-9]{10}:built$/);
    // Never a base image, never another stack's, never a pattern.
    expect(calls.filter((c) => c[1] === 'rm').map((c) => c[2])).toEqual([
      builtImageName(w, 'api'),
      'nc-x-11111111-notes-api:built',
      pulledImageName(w, 'db'),
    ]);
    expect(here.has('postgres:16')).toBe(true);
    expect(here.has('nc-x-11111111-notes-web-x:built')).toBe(true);
  });
});
