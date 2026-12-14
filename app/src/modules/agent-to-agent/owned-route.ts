// Agent-to-agent target choice when sessions belong to people (session-ownership.ts).
// agent-route.ts hands resolveTargetSession here whenever an ownership is
// registered; without one, upstream's choice runs unchanged.
import { getSession, getSessionsByAgentGroup } from '../../db/sessions.js';
import { log } from '../../log.js';
import { resolveSession, withExistingMailboxSession } from '../../session-manager.js';
import type { Session } from '../../types.js';
import type { RoutableAgentMessage } from './agent-route.js';
import { a2aSessionOwnership, type A2aSessionOwnership } from './session-ownership.js';

/**
 * A message never crosses people: it reaches the receiving agent's session for
 * the SAME person (their own, else the agent's common one), never another
 * member's. Without this, a new message went to the target's most recent
 * session, whoever's it was, and ran under that member's credentials.
 */
async function sameOwnerSession(
  o: A2aSessionOwnership,
  sourceSession: Session,
  targetAgentGroupId: string,
): Promise<Session> {
  const owner = o.ownerOf(sourceSession);
  if (owner) {
    const own = await o.memberSession(targetAgentGroupId, owner, sourceSession).catch((err) => {
      log.warn('a2a: member session lookup failed; using the common session', {
        targetAgentGroupId,
        err: err instanceof Error ? err.message : String(err),
      });
      return null;
    });
    if (own) return own;
  }
  // The common session: the one on the source's own chat and thread, else the
  // chat's main one, else the most recent. Never a member's, never a task's.
  const common = (await getSessionsByAgentGroup(targetAgentGroupId))
    .filter((s) => s.status === 'active' && o.ownerOf(s) === null && !s.thread_id?.startsWith('system:'))
    .sort((a, b) => (b.created_at > a.created_at ? 1 : b.created_at < a.created_at ? -1 : 0));
  const sameThread = sourceSession.messaging_group_id
    ? common.find(
        (s) =>
          s.messaging_group_id === sourceSession.messaging_group_id &&
          s.thread_id === (owner ? null : sourceSession.thread_id),
      )
    : undefined;
  const pick = sameThread ?? common.find((s) => s.thread_id === null) ?? common[0];
  if (pick) return pick;
  // None yet: start one (no chat, no thread). 'shared' with no chat never
  // reuses an existing row, so it cannot land on a member's session.
  return (await resolveSession(targetAgentGroupId, null, null, 'shared')).session;
}

/**
 * The receiving session, or null when no ownership is registered (the caller
 * then runs upstream's choice). A reply goes back to the conversation that
 * asked, whoever's it is; a guess (the peer's last conversation with this one)
 * only within the same person's conversations.
 */
export async function ownedTargetSession(
  msg: RoutableAgentMessage,
  sourceSession: Session,
  targetAgentGroupId: string,
): Promise<Session | null> {
  const o = a2aSessionOwnership();
  if (!o) return null;
  const origin = await withExistingMailboxSession(sourceSession.agent_group_id, sourceSession.id, (srcDb) => {
    if (msg.in_reply_to) {
      const asked = srcDb.getInboundSourceSessionId(msg.in_reply_to);
      if (asked) return { id: asked, reply: true };
    }
    const recent = srcDb.getMostRecentPeerSourceSessionId(targetAgentGroupId);
    return recent ? { id: recent, reply: false } : null;
  });
  if (origin) {
    const candidate = await getSession(origin.id);
    if (
      candidate &&
      candidate.agent_group_id === targetAgentGroupId &&
      candidate.status === 'active' &&
      (origin.reply || o.ownerOf(candidate) === o.ownerOf(sourceSession))
    ) {
      return candidate;
    }
  }
  return sameOwnerSession(o, sourceSession, targetAgentGroupId);
}
