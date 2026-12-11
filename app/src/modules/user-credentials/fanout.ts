/**
 * UserCreds shared-context fan-out.
 *
 * On a per-member session's wake turn, write the full recent room transcript
 * into that member's session — the current message as the wake (trigger=1), the
 * rest as context (trigger=0) — so the responding agent always has the whole
 * conversation, even though each member runs in their own container. Idle
 * members catch up the same way when they next speak.
 *
 * Stable ids `user-creds-<session>-<roomMsgId>` make this idempotent: re-syncing each
 * turn only adds genuinely new messages. Content matches the webchat inbound
 * shape ({text, sender, senderName}) so the agent-runner formats it identically.
 *
 * BLAST RADIUS (by design): in a SHARED UserCreds room, every connected member's
 * own container receives the full room transcript — i.e. each member's container
 * is a read surface for all members' message *content* (never their
 * credentials — keys never cross containers). This is the price of giving each
 * per-member agent full conversational context in a shared room. It is NOT a
 * fit for rooms whose members shouldn't see each other's messages; for that,
 * use separate (non-shared) agent groups or per-member rooms. Credential
 * isolation is unaffected — only transcript content fans out.
 */
import fs from 'node:fs';
import path from 'node:path';

import { getWebchatMessages, type WebchatMessage } from '../../channels/webchat/db.js';
import { memberThreadFromKey } from './identity.js';
import { uploadsDir } from '../../channels/webchat/files.js';
import { openInboundDb, openOutboundDb, syncSessionContext, type ContextMessage } from '../../session-db-access.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { getDb } from '../../db/connection.js';
import type { SessionInboundWriterArgs } from '../../seam/index.js';
import { log } from '../../log.js';

const TRANSCRIPT_LIMIT = 60;
// Side-channel rows (a2a copies, approval cards) are not conversation turns.
const SKIP_TYPES = new Set(['a2a', 'approval', 'approval_resolved']);

// Only the turn's own file is inlined as base64. Historical file rows get a
// text marker instead: syncSessionContext skips ids it has already written, so
// re-encoding every past upload on every turn would be pure waste — and a
// 60-message transcript of large files would dwarf the turn itself.
// `extractAttachmentFiles` stages `data` only (it ignores `hostPath`), so a
// file above this cap can only be described, not delivered.
const INLINE_ATTACHMENT_CAP = 25 * 1024 * 1024;

/**
 * Build the inbound content for one transcript row. A file row's `content`
 * column holds only the caption — the bytes live in `file_meta`, so `content`
 * alone would hand the agent a blank message for every upload.
 */
function contentFor(m: WebchatMessage, roomId: string, isCurrent: boolean): string {
  const base = { sender: m.sender, senderName: m.sender, senderId: '' };
  const fm = m.file_meta;
  if (!fm) return JSON.stringify({ text: m.content, ...base });

  const marker = `[File: ${fm.filename} (${fm.mime}, ${fm.size} bytes)]`;
  const described = m.content ? `${marker}\n${m.content}` : marker;

  if (!isCurrent || fm.size > INLINE_ATTACHMENT_CAP) {
    return JSON.stringify({ text: described, ...base });
  }
  try {
    // Filenames on disk are the uuid+ext we generated at upload; basename of
    // the served URL is that name.
    const local = path.join(uploadsDir(roomId), path.basename(fm.url));
    const data = fs.readFileSync(local).toString('base64');
    // With a real attachment the formatter renders the "saved to
    // /workspace/inbox/..." line, so the caption alone is the right text —
    // same rule as the webchat upload path's inboundForFile.
    return JSON.stringify({
      text: m.content,
      ...base,
      attachments: [
        {
          name: fm.filename,
          type: fm.mime.startsWith('image/') ? 'image' : 'file',
          data,
          size: fm.size,
          mime: fm.mime,
        },
      ],
    });
  } catch (err) {
    // Unreadable on disk — still tell the agent the file exists rather than
    // handing it an empty message.
    log.warn('UserCreds fan-out: could not inline attachment', {
      file: fm.filename,
      err: err instanceof Error ? err.message : err,
    });
    return JSON.stringify({ text: described, ...base });
  }
}

export async function writeMemberTranscript(args: SessionInboundWriterArgs): Promise<boolean> {
  // Scope to the session's OWN thread (the session key is (user, thread)), or
  // the agent answers a room message into a topic thread. A bare-user key has
  // no thread — fall back to the room-wide read.
  const thread = memberThreadFromKey(args.session.thread_id);
  const transcript = thread
    ? getWebchatMessages(args.roomId, TRANSCRIPT_LIMIT, thread)
    : getWebchatMessages(args.roomId, TRANSCRIPT_LIMIT);
  const msgs: ContextMessage[] = [];
  let sawCurrent = false;
  for (const m of await transcript) {
    if (SKIP_TYPES.has((m as { message_type?: string }).message_type ?? '')) continue;
    const isCurrent = m.id === args.currentMessageId;
    if (isCurrent) sawCurrent = true;
    msgs.push({
      id: `user-creds-${args.session.id}-${m.id}`,
      kind: 'chat',
      timestamp: new Date(m.created_at).toISOString(),
      platformId: args.deliveryAddr.platformId,
      channelType: args.deliveryAddr.channelType,
      threadId: args.deliveryAddr.threadId,
      content: contentFor(m, args.roomId, isCurrent),
      trigger: isCurrent ? 1 : 0,
    });
  }
  // If the current message isn't in the transcript yet (timing), let the router
  // do its normal single-message write so the turn still wakes correctly.
  if (!sawCurrent) return false;
  syncSessionContext(args.agentGroupId, args.session.id, msgs);
  return true;
}

/**
 * Catch-up for a room's COMMON session (no member key). While a member's own
 * credential is connected their turns run in their own session, so the common
 * one never sees that exchange — the agent's replies included. When the
 * credential goes, their next turn lands in the common session with none of
 * it ("I asked those questions in a different session"). Before such a turn,
 * add the room messages of this thread the session has not seen as context
 * (trigger=0), so switching credentials changes the key, not the history.
 *
 * Only rooms where this agent has had member sessions: elsewhere every turn
 * already goes to the common session. Seen = in the session's inbox (any id
 * shape that names the room message) or sent by the session itself (its
 * outbox texts — webchat stores agent replies verbatim). Only people's
 * messages and this agent's own replies: other agents' turns were never this
 * agent's context. Bounded by TRANSCRIPT_LIMIT; idempotent via stable ids.
 */
const CATCHUP_PREFIX = 'catchup-';
// Not turns either: room dividers and skill-draft cards.
const CATCHUP_SKIP = new Set(['context-divider', 'skill_draft']);

/**
 * The room message id an inbox row names, if any: `<roomId>:<agentGroup>` (the
 * router), `<roomId>:<ag>:echo:<target>` (a sibling echo), or this module's
 * prefixed context ids. Room ids are uuids, so they hold no ':'.
 */
export function roomIdOfInboxRow(id: string, sessionId: string): string | null {
  for (const p of [`user-creds-${sessionId}-`, `${CATCHUP_PREFIX}${sessionId}-`]) {
    if (id.startsWith(p)) return id.slice(p.length);
  }
  const i = id.indexOf(':');
  return i > 0 ? id.slice(0, i) : null;
}

/** Did an echo or backfill row (text possibly cut with '…') already carry this text? */
export function carriedBy(text: string, echoes: string[]): boolean {
  return echoes.some((e) => e === text || (e.endsWith('…') && e.length > 1 && text.startsWith(e.slice(0, -1))));
}

async function hadMemberSessions(agentGroupId: string, roomId: string): Promise<boolean> {
  const row = await getDb().get(
    `SELECT 1 AS x FROM sessions s JOIN messaging_groups mg ON mg.id = s.messaging_group_id
      WHERE s.agent_group_id = ? AND mg.platform_id = ? AND s.thread_id LIKE '%::%' LIMIT 1`,
    agentGroupId,
    roomId,
  );
  return !!row;
}

function textOf(raw: string): string | null {
  try {
    const t = (JSON.parse(raw) as { text?: unknown }).text;
    return typeof t === 'string' ? t.trim() : null;
  } catch {
    return null;
  }
}

export async function writeSessionCatchUp(args: SessionInboundWriterArgs): Promise<void> {
  if (args.deliveryAddr.channelType !== 'webchat') return;
  if (memberThreadFromKey(args.session.thread_id)) return;
  if (!(await hadMemberSessions(args.agentGroupId, args.roomId))) return;
  const agent = await getAgentGroup(args.agentGroupId);
  if (!agent) return;

  const seen = new Set<string>();
  const echoes: string[] = [];
  const inbox = openInboundDb(args.agentGroupId, args.session.id);
  try {
    for (const r of inbox.prepare('SELECT id, content FROM messages_in').all() as { id: string; content: string }[]) {
      // Cross-session echoes and backfill carry text, not the room id.
      if (r.id.includes(':backfill:') || r.id.includes(':echo:')) {
        const t = textOf(r.content);
        if (t) echoes.push(t);
      }
      const rid = roomIdOfInboxRow(r.id, args.session.id);
      if (rid) seen.add(rid);
    }
  } finally {
    inbox.close();
  }
  const sent = new Set<string>();
  try {
    const out = openOutboundDb(args.agentGroupId, args.session.id);
    try {
      for (const r of out.prepare('SELECT content FROM messages_out').all() as { content: string }[]) {
        const t = textOf(r.content);
        if (t) sent.add(t);
      }
    } finally {
      out.close();
    }
  } catch {
    /* no outbox yet: the session has sent nothing */
  }

  const thread = args.session.thread_id ?? 'main';
  const msgs: ContextMessage[] = [];
  for (const m of await getWebchatMessages(args.roomId, TRANSCRIPT_LIMIT, thread)) {
    if (m.id === args.currentMessageId || seen.has(m.id)) continue;
    if (SKIP_TYPES.has(m.message_type) || CATCHUP_SKIP.has(m.message_type)) continue;
    const fromAgent = m.sender_type === 'agent';
    // A rate-limit notice is stored under the agent's name but is not its reply.
    if (fromAgent && m.limit_resets_at != null) continue;
    if (fromAgent && m.sender !== agent.name) continue;
    const text = (m.content ?? '').trim();
    if (fromAgent && sent.has(text)) continue;
    if (text && carriedBy(text, echoes)) continue;
    msgs.push({
      id: `${CATCHUP_PREFIX}${args.session.id}-${m.id}`,
      kind: 'chat',
      timestamp: new Date(m.created_at).toISOString(),
      platformId: args.deliveryAddr.platformId,
      channelType: args.deliveryAddr.channelType,
      threadId: args.deliveryAddr.threadId,
      content: contentFor(m, args.roomId, false),
      trigger: 0,
    });
  }
  if (msgs.length === 0) return;
  syncSessionContext(args.agentGroupId, args.session.id, msgs);
  log.info('UserCreds catch-up: common session given missed room messages', {
    sessionId: args.session.id,
    count: msgs.length,
  });
}
