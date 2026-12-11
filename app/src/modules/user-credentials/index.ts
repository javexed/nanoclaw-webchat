/**
 * UserCreds module — secure shared-room bring-your-own-key.
 *
 * Self-registers a session-key resolver so that, in a webchat room opted into
 * a non-disabled credential mode, a member who has connected their own
 * Anthropic key gets their OWN per-member session (keyed by userId). That
 * session's container spawns under the member's OneCLI identity, so the
 * gateway injects their key — no shared per-turn token, nothing to replay.
 *
 * Imported for side effects by src/modules/index.js (added by the installer).
 */
import { resolveSession, writeOutboundDirect } from '../../session-manager.js';
import {
  registerSessionCatchUp,
  registerSessionKeyResolver,
  registerSessionInboundWriter,
  registerTurnGate,
} from '../../seam/index.js';
import {
  registerAgentIdentityResolver,
  registerContainerEnvResolver,
  registerSessionPrepareHook,
} from '../../seam/index.js';
import { writeMemberTranscript, writeSessionCatchUp } from './fanout.js';
import { log } from '../../log.js';
import { getDb, hasTable } from '../../db/connection.js';
import { registerApprovalAgentGroupFallback } from '../approvals/agent-identity.js';
import { getEffectiveRoomMode, getCredentialsConfig } from '../../channels/webchat/db.js';
import {
  userHasConnectedCredential,
  getUserCredential,
  getUserCredsCredential,
  agentGroupForUserCredsAgent,
} from './db.js';
import { ensureGroupEnrollment, ensurePersonalEnrollment, userCredsProviderForGroup } from './onboard.js';
import { apiKeyAllowedFor, credentialName, oauthAllowedFor } from './policy.js';
import { realOnecliAdmin } from './onecli-admin.js';
import {
  memberSessionKey,
  memberThreadFromKey,
  memberUserFromKey,
  userCredsAgentIdentifier,
  WORKSPACE_DEFAULT_USER_ID,
} from './identity.js';
import { getMessagingGroup } from '../../db/messaging-groups.js';
import { registerA2aSessionOwnership } from '../agent-to-agent/session-ownership.js';

/** The agent group's provider, mapped to the two UserCreds-supported families. */

// Sentinel bearer for a per-member OAuth container. Its value is irrelevant
// beyond being non-empty: it flips Claude Code into OAuth mode (so it sends
// `Authorization: Bearer <sentinel>` + the oauth beta header), and OneCLI
// overwrites it on the wire with the member's real vault token. Mirrors the
// host-side drafter (src/channels/webchat/drafter.ts).
const OAUTH_SENTINEL = 'placeholder';

/**
 * One evaluation feeding BOTH routing seams: the session-key resolver (route a
 * permitted member to their per-member session) and the turn gate (veto a
 * 'required' room for a member with no permitted credential).
 */
async function evaluateRoomCredState(
  mg: { id: string; channel_type: string; platform_id: string },
  agentGroupId: string,
  userId: string | null,
  threadId?: string | null,
): Promise<{
  override: { sessionMode: 'per-thread'; threadId: string } | null;
  requiredBlocked: boolean;
  credName: string;
}> {
  const none = { override: null, requiredBlocked: false, credName: '' };
  // UserCreds is webchat-only and opt-in per room. Fail safe to no effect.
  if (mg.channel_type !== 'webchat' || !userId) return none;
  if (!(await hasTable(getDb(), 'webchat_room_settings'))) return none;
  // Effective mode = the room's override, else the global default. Which
  // credential TYPES the workspace accepts (key / OAuth, per provider) is set on
  // the Credentials admin page; the room's mode is the master switch over both.
  const provider = await userCredsProviderForGroup(agentGroupId);
  const cfg = await getCredentialsConfig();
  const mode = await getEffectiveRoomMode(mg.platform_id);
  // 'disabled' (User credentials: Off) means no UserCreds at all — neither key nor
  // OAuth — regardless of what the workspace accepts. Otherwise each method
  // applies if the workspace accepts it for this provider.
  // Grok has no API-key path, so it is never offered one.
  const apiOffered = mode !== 'disabled' && apiKeyAllowedFor(provider, cfg);
  const oauthOffered = mode !== 'disabled' && oauthAllowedFor(provider, cfg);
  const perMember = {
    ...none,
    override: { sessionMode: 'per-thread' as const, threadId: memberSessionKey(userId, threadId) },
  };

  // A member gets their own per-member session if their connected credential
  // is still PERMITTED by current policy — so flipping an allowance off (or a
  // room to disabled) stops already-connected members routing, not just new ones.
  // The per-(user,group) OneCLI agent is created lazily at spawn (prepare hook).
  // Key by (user, thread), not user alone: a per-member session that ignores
  // the thread collapses a room's threads into one queue, and the agent then
  // answers a room message into a topic thread.
  if (apiOffered || oauthOffered) {
    const cred = await getUserCredential(userId, provider);
    if (cred?.status === 'active' && (cred.cred_type === 'oauth_token' ? oauthOffered : apiOffered)) return perMember;
    // No permitted credential: API-key 'required' rooms decline with guidance,
    // personal secrets or not (they are no model credential).
    if (mode === 'required') return { ...none, requiredBlocked: true, credName: credentialName(provider) };
  }
  // Personal secrets (a PAT of their own) need their own identity, so their own
  // session, on the workspace's model credential: in every room, User
  // credentials Off included, since that setting is about the model credential.
  if (await hasPersonalEnrollment(userId, agentGroupId)) return perMember;
  // Otherwise (optional, OAuth-only, or UserCreds off) the shared session.
  return none;
}

/** An enrollment for personal secrets alone: no credential of the member's (ensurePersonalEnrollment). */
async function hasPersonalEnrollment(userId: string, agentGroupId: string): Promise<boolean> {
  const row = await getUserCredsCredential(userId, agentGroupId);
  return row?.status === 'active' && !row.secret_id;
}

/**
 * Agent-to-agent messages stay with the person whose conversation sent them.
 * A session's person is the user half of its per-member key (or a bare user
 * id, the older shape the spawn hook also reads as one). On the receiving
 * agent, that person's session is the one the router would give them in the
 * same chat and thread (evaluateRoomCredState: their own credential or
 * personal secrets there); without one, the agent's common session.
 */
export function a2aSessionOwner(threadId: string | null): string | null {
  if (!threadId) return null;
  return memberUserFromKey(threadId) ?? (threadId.startsWith('webchat:') ? threadId : null);
}

export async function a2aMemberSession(
  targetAgentGroupId: string,
  owner: string,
  source: { messaging_group_id: string | null; thread_id: string | null },
): Promise<Awaited<ReturnType<typeof resolveSession>>['session'] | null> {
  if (!source.messaging_group_id) return null;
  const mg = await getMessagingGroup(source.messaging_group_id);
  if (!mg) return null;
  // Only an agent in that chat has a conversation there to join.
  const wired = await getDb().get(
    `SELECT 1 FROM messaging_group_agents WHERE messaging_group_id = ? AND agent_group_id = ? LIMIT 1`,
    mg.id,
    targetAgentGroupId,
  );
  if (!wired) return null;
  const thread = memberThreadFromKey(source.thread_id);
  const state = await evaluateRoomCredState(mg, targetAgentGroupId, owner, thread && thread !== 'main' ? thread : null);
  if (!state.override) return null;
  return (await resolveSession(targetAgentGroupId, mg.id, state.override.threadId, 'per-thread')).session;
}

registerA2aSessionOwnership({
  ownerOf: (session) => a2aSessionOwner(session.thread_id),
  memberSession: (targetAgentGroupId, owner, source) => a2aMemberSession(targetAgentGroupId, owner, source),
});

registerSessionKeyResolver(async (mg, agentGroupId, userId, threadId) => {
  return (await evaluateRoomCredState(mg, agentGroupId, userId, threadId)).override;
});

// The veto half (seam contract: core records the drop with our reason; the
// user-facing notice is OURS to post). De-duped per (room, user) for a short
// window so context fan-out in multi-agent rooms doesn't repeat the notice.
const noticeSentAt = new Map<string, number>();
const NOTICE_DEDUPE_MS = 5 * 60 * 1000;
registerTurnGate(async (mg, agentGroupId, userId) => {
  // FAIL CLOSED where it matters (the seam skips a throwing gate): if we
  // cannot evaluate credential state, a required-mode room must veto rather
  // than silently bill the workspace key. Known-optional/disabled rooms keep
  // availability on an evaluation bug.
  let state: Awaited<ReturnType<typeof evaluateRoomCredState>>;
  try {
    // Await INSIDE the try, or a rejection escapes this catch and fail-closed
    // silently becomes fail-open (the gate runner skips a throwing gate).
    state = await evaluateRoomCredState(mg, agentGroupId, userId);
  } catch (err) {
    let required = true; // unknown mode → treat as required
    try {
      required = (await getEffectiveRoomMode(mg.platform_id)) === 'required';
    } catch {
      /* mode unreadable too — stay closed */
    }
    if (!required) return null;
    log.warn('UserCreds gate: evaluation failed in a required-mode room — vetoing (fail closed)', {
      agentGroupId,
      roomId: mg.platform_id,
      err: String(err),
    });
    return { reason: 'user-creds-evaluation-failed' };
  }
  if (!state.requiredBlocked) return null;
  const dedupeKey = `${mg.id}:${userId}`;
  const last = noticeSentAt.get(dedupeKey) ?? 0;
  if (Date.now() - last > NOTICE_DEDUPE_MS) {
    noticeSentAt.set(dedupeKey, Date.now());
    // Best-effort: a failed notice must never cancel the veto (the whole
    // point is that the shared key is not billed).
    try {
      // Write into the room's REAL shared session (idempotently resolved) so
      // the sweep delivery poll actually delivers it.
      const noticeSession = (await resolveSession(agentGroupId, mg.id, null, 'shared')).session;
      await writeOutboundDirect(agentGroupId, noticeSession.id, {
        id: `user-creds-block-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        kind: 'chat',
        platformId: mg.platform_id,
        channelType: mg.channel_type,
        threadId: null,
        content: JSON.stringify({
          text: `This room requires your own ${state.credName} — connect it in the banner above the chat.`,
        }),
      });
    } catch {
      /* notice is cosmetic next to the veto */
    }
  }
  return { reason: 'user-creds-required-no-key' };
});

// A per-member session (thread_id = userId) whose member has connected a
// credential for this room's provider spawns under the member's own OneCLI
// identity → gateway injects THEIR credential. The agent itself is created by
// the prepare hook below (which runs first), so this just names it.
registerAgentIdentityResolver((agentGroupId, threadId) => {
  // Sync by contract — reads what the prepare hook above staged. The key-decode
  // subtlety (member key vs bare user id) lives in the hook now, once.
  return spawnCache.get(spawnKey(agentGroupId, threadId))?.identity ?? null;
});

// Cache for the SYNC resolvers below. The seam's identity/env resolvers cannot
// await (the driver calls them synchronously mid-spawn); this hook runs first —
// that ordering is the hook's documented contract — and stages every async
// answer they will need. Keyed by (group, thread) so per-member and base
// sessions of one group never read each other's entry.
const spawnCache = new Map<string, { identity: string | null; env: Record<string, string> }>();
const spawnKey = (agentGroupId: string, threadId: string | null): string => `${agentGroupId}\u0000${threadId ?? ''}`;

registerSessionPrepareHook(async (agentGroupId, threadId) => {
  const provider = await userCredsProviderForGroup(agentGroupId);
  const userId = memberUserFromKey(threadId) ?? threadId;
  const connected = !!userId && (await userHasConnectedCredential(userId, provider));
  // Personal secrets without a key of their own: their own identity all the same.
  const personal = !connected && !!userId && (await hasPersonalEnrollment(userId, agentGroupId));

  // Identity: a connected member's session runs under THEIR OneCLI identity.
  const identity = connected || personal ? userCredsAgentIdentifier(agentGroupId, userId!) : null;

  // Env: Claude OAuth sessions need the sentinel treatment (see the comment on
  // the resolver below); API-key and non-Claude sessions need nothing.
  let env: Record<string, string> = {};
  if (provider === 'claude') {
    const oauthEnv = { CLAUDE_CODE_OAUTH_TOKEN: OAUTH_SENTINEL, ANTHROPIC_API_KEY: '' };
    const cred = userId ? await getUserCredential(userId, 'claude') : null;
    if (cred?.status === 'active') {
      env = cred.cred_type === 'oauth_token' ? oauthEnv : {};
    } else {
      const ws = await getUserCredential(WORKSPACE_DEFAULT_USER_ID, 'claude');
      env = ws?.status === 'active' && ws.cred_type === 'oauth_token' ? oauthEnv : {};
    }
  }
  spawnCache.set(spawnKey(agentGroupId, threadId), { identity, env });

  // Enrollment LAST, after the cache is staged: it talks to OneCLI and may
  // throw (the hook runner isolates that), and a provisioning failure must not
  // wipe the identity/env staging — the gateway will surface its own error at
  // spawn if the agent truly doesn't exist.
  if (connected) await ensureGroupEnrollment(realOnecliAdmin, userId!, agentGroupId);
  // A provider switch since the personal enrollment: bring it onto the new provider's credential.
  else if (personal) await ensurePersonalEnrollment(realOnecliAdmin, userId!, agentGroupId);
});

// Claude OAuth members: put their per-member container in subscription/OAuth mode
// with a SENTINEL token and route Anthropic THROUGH OneCLI — OneCLI swaps the
// sentinel for the member's real token (a `generic` vault secret injected as
// `Authorization: Bearer …`). The real token never enters the container.
//
// Crucially we also BLANK `ANTHROPIC_API_KEY`: the OneCLI gateway sets it to
// `placeholder` on every agent so api-key agents send `x-api-key` for the
// gateway to overwrite. But an OAuth member's secret rewrites `Authorization`,
// not `x-api-key`, so a lingering `x-api-key: placeholder` would reach Anthropic
// and be rejected ("invalid API key"). Blanking it makes Claude Code use pure
// OAuth mode — `Authorization: Bearer` + the oauth beta header, no x-api-key.
// extraEnv is applied AFTER the gateway env, so this override wins.
//
// API-key members get {} (their key rides x-api-key, which the gateway swaps).
// Codex members get {}: gated on the Claude provider; Codex auth rides OneCLI's
// gateway auth.json stub (keyed by the per-member identity) — no env var.
//
// BASE sessions (no credentialed member — threadId null, a topic-thread id, or a
// member whose credential was revoked) run under the group's base OneCLI agent,
// which auto-injects the WORKSPACE DEFAULT secret in `all` mode. If that default
// is a subscription (OAuth) token, the base container needs the exact same
// sentinel treatment — otherwise it stays in x-api-key mode, the OAuth secret
// rewrites `Authorization` but not `x-api-key`, and Anthropic rejects the
// lingering `x-api-key: placeholder`. An API-key default needs nothing.
registerContainerEnvResolver((agentGroupId, threadId): Record<string, string> => {
  return spawnCache.get(spawnKey(agentGroupId, threadId))?.env ?? {};
});

// Approval routing: reverse a UserCreds per-member identity back to its agent group
// so credentialed-action approvals from a member's container reach the group's
// approvers.
registerApprovalAgentGroupFallback(async (externalId) => await agentGroupForUserCredsAgent(externalId));

// Shared context: on a per-member wake, write the full room transcript into the
// member's session (current → trigger=1, rest → trigger=0).
registerSessionInboundWriter(writeMemberTranscript);

// Catch-up: a turn in the room's common session first gets the room messages it
// missed while members ran in their own sessions (a credential disconnected).
registerSessionCatchUp(writeSessionCatchUp);

export {};
