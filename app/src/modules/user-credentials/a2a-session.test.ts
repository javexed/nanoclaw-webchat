/**
 * Agent-to-agent messages stay with the person whose conversation sent them:
 * on the receiving agent, the session the router would give that person in the
 * same chat and thread, else none (the caller then uses the common session).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { initTestDb, closeDb, getDb } from '../../db/connection.js';
import { runMigrations } from '../../db/migrations/index.js';
import { setRoomModeOverride } from '../../channels/webchat/db.js';
import { upsertUserCredential } from './db.js';
import { a2aMemberSession, a2aSessionOwner } from './index.js';

const ALICE = 'webchat:tailscale:alice@x.com';

beforeEach(async () => {
  await initTestDb();
  await runMigrations(getDb());
  for (const g of ['ag-L', 'ag-S', 'ag-out'])
    await getDb().run(
      `INSERT INTO agent_groups (id,name,folder,agent_provider,created_at) VALUES (?,?,?,NULL,'t')`,
      g,
      g,
      g,
    );
  await getDb().run(
    `INSERT INTO messaging_groups (id, channel_type, platform_id, instance, name, is_group, unknown_sender_policy, created_at)
       VALUES ('mg-1','webchat','room-1','webchat','Room',1,'strict','t')`,
  );
  for (const g of ['ag-L', 'ag-S'])
    await getDb().run(
      `INSERT INTO messaging_group_agents (id, messaging_group_id, agent_group_id, engage_mode, engage_pattern, sender_scope, ignored_message_policy, session_mode, priority, created_at)
         VALUES (?, 'mg-1', ?, 'pattern', '.', 'all', 'drop', 'shared', 0, 't')`,
      `mga-${g}`,
      g,
    );
  await setRoomModeOverride('room-1', 'optional');
});
afterEach(() => closeDb());

describe('a2aSessionOwner', () => {
  it('reads the person from a member key or a bare user id, and none from a common session', () => {
    expect(a2aSessionOwner(`${ALICE}::main`)).toBe(ALICE);
    expect(a2aSessionOwner(`${ALICE}::topic-9`)).toBe(ALICE);
    expect(a2aSessionOwner(ALICE)).toBe(ALICE);
    expect(a2aSessionOwner(null)).toBeNull();
    expect(a2aSessionOwner('10a2ab64-8fd3-435d-a94b-a08cb73cfc54')).toBeNull();
    expect(a2aSessionOwner('system:tasks:x')).toBeNull();
  });
});

describe('a2aMemberSession', () => {
  it('gives a connected member their own session on the other agent, same chat and thread', async () => {
    await upsertUserCredential(ALICE, 'claude', 'sec-1', 'api_key');
    const s = await a2aMemberSession('ag-S', ALICE, { messaging_group_id: 'mg-1', thread_id: `${ALICE}::topic-9` });
    expect(s).toMatchObject({ agent_group_id: 'ag-S', messaging_group_id: 'mg-1', thread_id: `${ALICE}::topic-9` });
    // The same one next time, not another.
    const again = await a2aMemberSession('ag-S', ALICE, { messaging_group_id: 'mg-1', thread_id: `${ALICE}::topic-9` });
    expect(again?.id).toBe(s?.id);
  });

  it('none for a member without their own credential there', async () => {
    expect(
      await a2aMemberSession('ag-S', ALICE, { messaging_group_id: 'mg-1', thread_id: `${ALICE}::main` }),
    ).toBeNull();
  });

  it('none for an agent outside the chat, or a source with no chat', async () => {
    await upsertUserCredential(ALICE, 'claude', 'sec-1', 'api_key');
    expect(
      await a2aMemberSession('ag-out', ALICE, { messaging_group_id: 'mg-1', thread_id: `${ALICE}::main` }),
    ).toBeNull();
    expect(await a2aMemberSession('ag-S', ALICE, { messaging_group_id: null, thread_id: `${ALICE}::main` })).toBeNull();
  });
});
