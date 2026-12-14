/**
 * Catch-up for a room's common session: a member who ran in their own session
 * (credential connected) and then disconnected must not land in a common
 * session that has never seen that exchange.
 */
import fs from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-catchup' };
});

import { initTestDb, closeDb } from '../../db/connection.js';
import { runMigrations } from '../../db/migrations/index.js';
import { createAgentGroup } from '../../db/agent-groups.js';
import { resolveSession } from '../../session-manager.js';
import { openInboundDb, openOutboundDbRw } from '../../session-db-access.js';
import { storeWebchatMessage } from '../../channels/webchat/db.js';
import { memberSessionKey } from './identity.js';
import { carriedBy, roomIdOfInboxRow, writeSessionCatchUp } from './fanout.js';
import type { Session } from '../../types.js';

const TEST_DIR = '/tmp/nanoclaw-test-catchup';
const ROOM = 'room-cu';
const AG = 'ag-cu';
const USER = 'webchat:tailscale:jo@example.com';
const now = () => new Date().toISOString();

let base: Session;

async function addr(session: Session, current: string) {
  return {
    agentGroupId: AG,
    session,
    roomId: ROOM,
    currentMessageId: current,
    deliveryAddr: { platformId: ROOM, channelType: 'webchat', threadId: null },
  };
}

function inboxIds(s: Session): string[] {
  const db = openInboundDb(AG, s.id);
  try {
    return (db.prepare('SELECT id FROM messages_in ORDER BY seq').all() as { id: string }[]).map((r) => r.id);
  } finally {
    db.close();
  }
}

function writeInbox(s: Session, id: string, text: string) {
  const db = openInboundDb(AG, s.id);
  try {
    const seq = ((db.prepare('SELECT MAX(seq) AS m FROM messages_in').get() as { m: number | null }).m ?? 0) + 2;
    db.prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, content, trigger, on_wake)
       VALUES (?, ?, 'chat', ?, 'completed', ?, 1, 0)`,
    ).run(id, seq, now(), JSON.stringify({ text }));
  } finally {
    db.close();
  }
}

function writeOutbox(s: Session, text: string) {
  const db = openOutboundDbRw(AG, s.id);
  try {
    const seq = ((db.prepare('SELECT MAX(seq) AS m FROM messages_out').get() as { m: number | null }).m ?? 0) + 2 + 1;
    db.prepare(`INSERT INTO messages_out (id, seq, timestamp, kind, content) VALUES (?, ?, ?, 'chat', ?)`).run(
      `out-${seq}`,
      seq,
      now(),
      JSON.stringify({ text }),
    );
  } finally {
    db.close();
  }
}

beforeEach(async () => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const db = await initTestDb();
  await runMigrations(db);
  await createAgentGroup({ id: AG, name: 'Forms', folder: 'cu', agent_provider: null, created_at: now() });
  await db.run(
    `INSERT INTO messaging_groups (id,channel_type,instance,platform_id,is_group,unknown_sender_policy,created_at)
     VALUES ('mg-cu','webchat','webchat',?,1,'public',?)`,
    ROOM,
    now(),
  );
  base = (await resolveSession(AG, 'mg-cu', null, 'shared')).session;
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('roomIdOfInboxRow', () => {
  it('reads every id shape that names a room message', () => {
    expect(roomIdOfInboxRow('m1:ag-cu', 's1')).toBe('m1');
    expect(roomIdOfInboxRow('user-creds-s1-m2', 's1')).toBe('m2');
    expect(roomIdOfInboxRow('catchup-s1-m3', 's1')).toBe('m3');
    expect(roomIdOfInboxRow('m4:ag-cu:echo:s1', 's1')).toBe('m4');
    expect(roomIdOfInboxRow('plain', 's1')).toBeNull();
  });

  it('knows text an echo or backfill row already carried, cut or whole', () => {
    expect(carriedBy('hello there', ['hello there'])).toBe(true);
    expect(carriedBy('a long message that was cut', ['a long mess…'])).toBe(true);
    expect(carriedBy('something else', ['a long mess…', 'hello'])).toBe(false);
  });
});

describe('common-session catch-up', () => {
  it('adds what the member session saw and the common one did not, once', async () => {
    const member = (await resolveSession(AG, 'mg-cu', memberSessionKey(USER, 'main'), 'per-thread')).session;
    // Seen by the common session: a message routed to it, and its own reply.
    const early = await storeWebchatMessage(ROOM, 'Jo', 'user', 'hello', 'main', USER);
    writeInbox(base, `${early.id}:${AG}`, 'hello');
    await storeWebchatMessage(ROOM, 'Forms', 'agent', 'hi there');
    writeOutbox(base, 'hi there');
    // The member-session exchange: the person's message and the agent's questions.
    const ask = await storeWebchatMessage(ROOM, 'Jo', 'user', 'review this', 'main', USER);
    const qs = await storeWebchatMessage(ROOM, 'Forms', 'agent', 'Ten questions: 1. …');
    // Another agent in the room: never this agent's context.
    await storeWebchatMessage(ROOM, 'Other', 'agent', 'not mine');
    // The turn now landing in the common session.
    const cur = await storeWebchatMessage(ROOM, 'Jo', 'user', 'answers: 1 yes', 'main', USER);

    await writeSessionCatchUp(await addr(base, cur.id));
    const ids = inboxIds(base);
    expect(ids).toContain(`catchup-${base.id}-${ask.id}`);
    expect(ids).toContain(`catchup-${base.id}-${qs.id}`);
    expect(ids.filter((i) => i.startsWith('catchup-'))).toHaveLength(2);
    expect(member.id).not.toBe(base.id);

    // Idempotent: a second turn adds nothing new.
    await writeSessionCatchUp(await addr(base, cur.id));
    expect(inboxIds(base).filter((i) => i.startsWith('catchup-'))).toHaveLength(2);
  });

  it('does nothing in a room that never had member sessions', async () => {
    await storeWebchatMessage(ROOM, 'Forms', 'agent', 'from somewhere');
    const cur = await storeWebchatMessage(ROOM, 'Jo', 'user', 'hi', 'main', USER);
    await writeSessionCatchUp(await addr(base, cur.id));
    expect(inboxIds(base)).toHaveLength(0);
  });

  it('leaves member sessions to their own transcript sync', async () => {
    const member = (await resolveSession(AG, 'mg-cu', memberSessionKey(USER, 'main'), 'per-thread')).session;
    await storeWebchatMessage(ROOM, 'Forms', 'agent', 'earlier');
    const cur = await storeWebchatMessage(ROOM, 'Jo', 'user', 'hi', 'main', USER);
    await writeSessionCatchUp(await addr(member, cur.id));
    expect(inboxIds(member)).toHaveLength(0);
  });
});
