/**
 * Compose project names survive the change of naming rule: rows that existed
 * before take the name Docker actually has for them (the last 8 letters and
 * digits of the group id on some installs, the hashed one on others), new rows
 * get the hashed one.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { INSTALL_SLUG } from '../../config.js';
import { moduleWebchatWorkloadComposeProject } from '../../channels/webchat/migration.js';
import { closeDb, getDb, initTestDb } from '../../db/connection.js';
import { runMigrations } from '../../db/migrations/index.js';
import { adoptComposeProjects, legacyComposeProject } from './compose-project.js';
import { projectName } from './docker.js';
import { defaultComposeProject, insertWorkload } from './store.js';

// The workloads table as a live install had it before this update.
const LIVE_WORKLOADS = `
  CREATE TABLE workloads (
    id TEXT PRIMARY KEY, agent_group_id TEXT NOT NULL, name TEXT NOT NULL,
    node TEXT NOT NULL DEFAULT 'local', state TEXT NOT NULL, compose_text TEXT NOT NULL,
    stack_json TEXT NOT NULL, addresses_json TEXT NOT NULL DEFAULT '{}', memory_mb INTEGER NOT NULL,
    cpus REAL NOT NULL, approved_memory_mb INTEGER NOT NULL, approved_cpus REAL NOT NULL,
    last_error TEXT, expires_at INTEGER, created_by TEXT, created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, approved_shape TEXT, placement_reason TEXT, moved_at INTEGER,
    lost_at INTEGER, restore_asked_at INTEGER, egress_hosts TEXT, egress_epoch INTEGER NOT NULL DEFAULT 0,
    egress_keys TEXT NOT NULL DEFAULT 'nanoclaw', sleep_after_h INTEGER, asleep_at INTEGER)`;

const insertLive = (id: string, group: string, name: string) =>
  getDb().run(
    `INSERT INTO workloads (id, agent_group_id, name, node, state, compose_text, stack_json, memory_mb, cpus,
       approved_memory_mb, approved_cpus, created_at, updated_at)
     VALUES (?, ?, ?, 'local', 'stopped', 'services: {}', '{}', 512, 0.5, 512, 0.5, 1, 1)`,
    id,
    group,
    name,
  );

beforeEach(async () => {
  await initTestDb();
});
afterEach(async () => {
  await closeDb();
});

describe('compose project names', () => {
  it('derives the legacy name exactly as live did', () => {
    expect(legacyComposeProject('abcd1234', 'ag-1700000000000-abc123', 'forms-standby')).toBe(
      'nc-abcd1234-00abc123-forms-standby',
    );
    expect(legacyComposeProject('abcd1234', 'a00000000-1111-2222-3333-444455556666', 'records')).toBe(
      'nc-abcd1234-55556666-records',
    );
  });

  it('takes the legacy name only where Docker has it, and leaves stored names alone', async () => {
    await getDb().exec(LIVE_WORKLOADS);
    await insertLive('w1', 'ag-1700000000000-abc123', 'forms'); // legacy containers
    await insertLive('w2', 'a77777777-8888-9999-aaaa-bbbbccccdddd', 'shop'); // hashed already
    await insertLive('w3', 'ag-3', 'gone'); // nothing anywhere
    await insertLive('w4', 'ag-4', 'away'); // its node can't be asked
    await moduleWebchatWorkloadComposeProject.up(getDb() as never);
    expect(await getDb().get(`SELECT COUNT(*) AS n FROM workloads WHERE compose_project IS NULL`)).toEqual({ n: 4 });

    const legacyW1 = legacyComposeProject(INSTALL_SLUG, 'ag-1700000000000-abc123', 'forms');
    const hashedW2 = defaultComposeProject('a77777777-8888-9999-aaaa-bbbbccccdddd', 'shop');
    const asked: string[] = [];
    const found = async (_node: string, project: string) => {
      asked.push(project);
      if (project.endsWith('-away')) return null;
      return project === legacyW1 || project === hashedW2;
    };
    expect(await adoptComposeProjects({ found })).toBe(3);
    const rows = (await getDb().all('SELECT id, compose_project FROM workloads ORDER BY id')) as {
      id: string;
      compose_project: string | null;
    }[];
    expect(rows).toEqual([
      { id: 'w1', compose_project: legacyW1 },
      { id: 'w2', compose_project: hashedW2 },
      { id: 'w3', compose_project: defaultComposeProject('ag-3', 'gone') },
      { id: 'w4', compose_project: null },
    ]);

    // Run again (or after an operator set a name by hand): only the unreached row is asked about.
    await getDb().run(`UPDATE workloads SET compose_project = 'nc-custom' WHERE id = 'w1'`);
    asked.length = 0;
    expect(await adoptComposeProjects({ found })).toBe(0);
    expect(asked.every((p) => p.endsWith('-away'))).toBe(true);
    expect(
      ((await getDb().get(`SELECT compose_project FROM workloads WHERE id = 'w1'`)) as { compose_project: string })
        .compose_project,
    ).toBe('nc-custom');
  });

  it('keeps the hashed name when both names have something', async () => {
    await getDb().exec(LIVE_WORKLOADS);
    await insertLive('w1', 'ag-1700000000000-abc123', 'forms');
    await moduleWebchatWorkloadComposeProject.up(getDb() as never);
    await adoptComposeProjects({ found: async () => true });
    expect(await getDb().get(`SELECT compose_project FROM workloads`)).toEqual({
      compose_project: defaultComposeProject('ag-1700000000000-abc123', 'forms'),
    });
  });

  it('gives a new workload the hashed name, stored with it', async () => {
    await runMigrations(getDb());
    const w = await insertWorkload({
      agentGroupId: 'ag-1700000000000-abc123',
      name: 'notes',
      composeText: 'services: {}',
      stack: { total: { memoryMb: 256, cpus: 0.25 } } as never,
      addresses: {},
      expiresAt: null,
      createdBy: null,
      approvedShape: null,
    });
    expect(w.composeProject).toBe(defaultComposeProject('ag-1700000000000-abc123', 'notes'));
    expect(w.composeProject).toMatch(new RegExp(`^nc-${INSTALL_SLUG}-[a-f0-9]{12}-notes$`));
    expect(projectName(w)).toBe(w.composeProject);
    // A row a migration has not reached still gets a name.
    expect(projectName({ agentGroupId: 'g', name: 'x', composeProject: null })).toBe(defaultComposeProject('g', 'x'));
  });
});
