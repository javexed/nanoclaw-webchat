/**
 * Webchat channel — embedded HTTP + WebSocket chat server with PWA frontend.
 *
 * Disabled by default (`WEBCHAT_ENABLED=true` in .env); binds `WEBCHAT_HOST`
 * (default 127.0.0.1) : `WEBCHAT_PORT` (default 3100). Auth methods and their
 * resolution order live in auth.ts. The adapter mirrors agent traffic into
 * webchat_messages for the PWA's history; routing/delivery still flows through
 * the session DBs like every other channel.
 */
// Side-effect import — must run before any transitive webchat import that
// reads `process.env.WEBCHAT_*` at module load (auth.ts, server.ts, push.ts,
// drafter.ts). See env-load.ts for the rationale.
import './env-load.js';
// Side-effect import — an installed tree whose data dir is gone refuses to
// boot before main() would create a fresh, empty database (data-guard.ts).
import './data-guard.js';

import { randomUUID } from 'crypto';

import { log } from '../../log.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { createMessagingGroup, getMessagingGroup, getMessagingGroupByPlatform } from '../../db/messaging-groups.js';
import { getPendingApproval } from '../../db/sessions.js';
import { registerLearningClassifierResolver } from '../../container-runtime-extras.js';
import {
  registerContainerConfigAugmentor,
  registerContainerEnvResolver,
  registerSessionPrepareHook,
} from '../../seam/index.js';
import { registerA2aRouteObserver } from '../../seam/index.js';
import { queueRateLimitResume } from './rate-limit-resume.js';
import { classifierParamsForModel, openCodeSpawnEnv, refreshRemoteModelSettings } from './models.js';
import { stagedEnv } from './staged-env.js';
import { registerChannelAdapter } from '../channel-registry.js';
import type { ChannelAdapter, ChannelSetup, InboundMessage, OutboundMessage } from '../adapter.js';
import type { AgentActivityStatus } from '../../seam/index.js';
import { isOllamaLenient, primeOllamaLenient, refreshOllamaLenient } from './ollama-lenient.js';
import { ensureRouterNetwork, syncRouterSecretHold } from './cloud-models.js';
import { pruneSigninSessions } from './signins.js';
import { pruneAuditFiles } from '../../audit.js';
import { redactSensitiveData } from './redact.js';
import { startWebchatServer, stopWebchatServer, type WebchatServer } from './server.js';
import { sweepMcpHealth } from './mcp-health.js';
import { sweepOrphanedCopilotLogins } from './server/copilot-connect.js';
import { startModelHostSweep, stopModelHostSweep } from './model-host-sync.js';
import { startMcpRelayIfAssigned, stopMcpRelay } from './mcp-relay.js';
import {
  APPROVAL_INBOX_PREFIX,
  deleteWebchatApprovalIndex,
  findActiveAgentForWebchatRoom,
  getEffectiveModelForAgent,
  getWebchatApprovalInboxes,
  getWebchatRoom,
  isApprovalInbox,
  markRoomApprovalResolved,
  markRoomSkillDraftResolved,
  skillDraftCardPosition,
  recordWebchatApproval,
  storeWebchatApprovalCard,
  storeWebchatSkillDraftCard,
  sessionKeyToThread,
  userForApprovalInbox,
  type WebchatRoomAgent,
  recordActivity,
  pruneActivity,
} from './db.js';
import {
  broadcast,
  pushApprovalResolvedToUser,
  pushApprovalToUser,
  recordTurnStart,
  recordTurnEnd,
  surfaceA2aMessage,
} from './state.js';
import { registerApprovalResolvedHandler } from '../../modules/approvals/primitive.js';
import { EXPIRY_USER, registerResendSurface } from '../../modules/approvals/expiry.js';
import { registerApprovalVenue } from '../../modules/approvals/words.js';
import { onSessionlessApprovalResolved } from '../../modules/approvals/sessionless.js';
import { registerModuleSweep } from '../../module-sweep.js';
import {
  approversInRoom,
  cardAudience,
  expiredNotice,
  patchApprovalCard,
  resolvedPatch,
  storeApprovalNotice,
  sweepApprovalReminders,
} from './inroom-approvals.js';
import { registerReplyPreviewSink } from '../../modules/agent-status/observers.js';
import { registerApprovalIntercept, registerApprovalRequestedListener } from '../../seam/index.js';
import { buildApprovalTriageView, maybePrejudgeApproval } from '../../modules/approvals/prejudge.js';
import { approveAdminModelSwitch, noteHumanMessage } from './admin-model-switch.js';
import { startReconcileLoop, stopReconcileLoop } from './reconcile.js';
import { deliveryKey, storeAgentDelivery } from './agent-delivery.js';
import { autoScheduleLimitRetry, limitResetsAtOf, limitRetryPending, setLimitRetryInbound } from './limit-retry.js';
import { replyPreviewFrame } from './reply-preview.js';
import { servedModelOf } from './served-model.js';
import { failureNoticeText, recordTurnMessage } from './turn-traces.js';
// A one-model-at-a-time server (the DGX Sparks): status, load, and a notice instead of an error.
import './model-control.js';
import {
  registerSkillDraftProposedListener,
  registerSkillDraftResolvedListener,
} from '../../modules/learning/events.js';
import { listSkillDrafts, resolveSkillDraft } from '../../db/skill-drafts.js';

export const CHANNEL_TYPE = 'webchat';

function isEnabled(): boolean {
  return process.env.WEBCHAT_ENABLED === 'true';
}

function createAdapter(): ChannelAdapter {
  let server: WebchatServer | null = null;
  // Captured at setup() time so deliver()'s loop-back fan-out can re-enter
  // the router. Null before setup, immutable after.
  let adapterConfig: ChannelSetup | null = null;

  // A reply the agent is still writing, shown in its thinking bubble until
  // the delivered message replaces it. Broadcast only — never stored, never on
  // the turn's record.
  registerReplyPreviewSink(async (preview) => {
    if (!server || preview.channelType !== CHANNEL_TYPE) return;
    const frame = await replyPreviewFrame(preview);
    server?.broadcast(preview.platformId, frame);
  });

  const adapter: ChannelAdapter = {
    name: 'webchat',
    channelType: CHANNEL_TYPE,
    // A session per (room, thread); main keys the null-thread session. See
    // docs/webchat/threads.md and threadToSessionKey().
    supportsThreads: true,

    async setup(config: ChannelSetup): Promise<void> {
      adapterConfig = config;
      const onInbound = (roomId: string, message: InboundMessage, threadId: string | null): void => {
        void (async () => {
          // Surface the room's display name to the router so messaging_groups
          // gets a friendly label on first sight (mirrors discord/slack).
          const room = await getWebchatRoom(roomId);
          if (room) {
            config.onMetadata(roomId, room.name, true);
          }
          // Standard inbound — userId resolution + access gating happens in
          // the router/permissions module via the `senderId` field that the
          // server attaches to message.content. threadId is the session key.
          const senderId = (message.content as { senderId?: unknown } | undefined)?.senderId;
          const text = (message.content as { text?: unknown } | undefined)?.text;
          if (typeof senderId === 'string')
            noteHumanMessage(roomId, threadId ?? null, senderId, typeof text === 'string' ? text : '');
          await config.onInbound(roomId, threadId, message);
        })().catch((err) => log.error('Webchat inbound failed', { roomId, err }));
      };
      // A retry scheduled at a rate-limit reset re-enters exactly as a typed message.
      setLimitRetryInbound(onInbound);
      server = await startWebchatServer({
        onInbound,
        onAction: (questionId, selectedOption, userId) => {
          // The host now resolves with what it did; the webchat route answers the clicker itself.
          Promise.resolve(config.onAction(questionId, selectedOption, userId)).catch((err: unknown) =>
            log.error('Webchat card action failed', { questionId, err }),
          );
        },
      });
      log.info('Webchat channel listening', { host: server.host, port: server.port, tls: server.tls });
      // Recovers messages marked delivered but never delivered (see reconcile.ts).
      startReconcileLoop(server);
      // Prune the durable activity log past its 30-day window. Daily is ample —
      // it is a retention floor, not a size cap, and the volume is modest.
      activityPruneTimer = setInterval(
        () => {
          pruneActivity().catch((err) => log.error('Activity-log prune failed', { err }));
          pruneSigninSessions().catch((err) => log.error('Sign-in session prune failed', { err }));
          // The audit log also prunes when it rolls over, but a quiet install may not
          // write for days: age its day files out here too.
          pruneAuditFiles();
        },
        24 * 60 * 60 * 1000,
      );
      // Hourly draft-expiry sweep (see sweepExpiredSkillDrafts above).
      draftExpiryTimer = setInterval(
        () => {
          try {
            sweepExpiredSkillDrafts().catch((err) => log.error('Draft expiry sweep failed', { err }));
          } catch (err) {
            log.error('Draft expiry sweep failed', { err });
          }
        },
        60 * 60 * 1000,
      );
      // MCP auth relay (credentials stay host-side) + hourly health/drift sweep.
      // Binds only if a server assignment already carries a relay token; an
      // install with no authed remote MCP server never opens the port.
      void startMcpRelayIfAssigned();
      // Before any spawn reads it: which groups run on a local Ollama model.
      primeOllamaLenient().catch((err) => log.warn('Ollama lenient-mode prime failed', { err }));
      // Which model hosts answer: failover at spawn, the classifier's host, the router's host list.
      startModelHostSweep();
      // A GitHub Copilot sign-in killed with the last host leaves a 0600 token
      // file in a temp dir, and maybe its login container.
      sweepOrphanedCopilotLogins().catch((err) => log.warn('Copilot sign-in sweep failed', { err: String(err) }));
      mcpHealthTimer = setInterval(
        () => {
          sweepMcpHealth().catch((err) => log.error('MCP health sweep failed', { err }));
        },
        60 * 60 * 1000,
      );
      // First pass shortly after boot so the MCP tab has fresh status.
      setTimeout(() => {
        sweepMcpHealth().catch((err) => log.error('MCP health sweep failed', { err }));
      }, 30_000).unref?.();
      // Agents spawned outside the PWA (e.g. a2a `create_agent`) are not wired
      // to a room; the operator wires them on demand.
    },

    async teardown(): Promise<void> {
      setLimitRetryInbound(null);
      stopReconcileLoop();
      stopModelHostSweep();
      stopMcpRelay();
      if (mcpHealthTimer) {
        clearInterval(mcpHealthTimer);
        mcpHealthTimer = null;
      }
      if (draftExpiryTimer) {
        if (activityPruneTimer) clearInterval(activityPruneTimer);
        clearInterval(draftExpiryTimer);
        draftExpiryTimer = null;
      }
      if (server) {
        await stopWebchatServer(server);
        server = null;
      }
    },

    isConnected(): boolean {
      return server !== null;
    },

    async openDM(handle: string): Promise<string> {
      // Per-user approval inbox: synthetic messaging_groups row keyed on the
      // handle, hidden from the room list. requestApproval() ultimately calls
      // adapter.deliver(channel_type='webchat', platform_id=this) which we
      // route to a per-user WS push instead of storing as a chat message.
      const platformId = `${APPROVAL_INBOX_PREFIX}${handle}`;
      if (!(await getMessagingGroupByPlatform('webchat', platformId))) {
        await createMessagingGroup({
          id: randomUUID(),
          channel_type: 'webchat',
          platform_id: platformId,
          name: `Approvals (${handle})`,
          is_group: 0,
          unknown_sender_policy: 'public',
          created_at: new Date().toISOString(),
        });
      }
      return platformId;
    },

    async deliver(platformId, threadId, message: OutboundMessage): Promise<string | undefined> {
      if (!server) return undefined;

      // Approval inbox path: ask_question payloads (and only those) to a
      // synthetic approvals: platform_id push to the connected approver's
      // clients via WS. They never become chat messages.
      if (isApprovalInbox(platformId)) {
        const handle = platformId.slice(APPROVAL_INBOX_PREFIX.length);
        const approverUserId = `webchat:${handle}`;
        const content = message.content as Record<string, unknown> | string | undefined;
        if (content && typeof content === 'object' && content.type === 'ask_question') {
          // Index it for /api/approvals/pending (trunk leaves
          // pending_approvals.platform_id unset). questionId IS the approval_id.
          const approvalId = (content as { questionId?: unknown }).questionId;
          if (typeof approvalId === 'string' && approvalId.length > 0) {
            await recordWebchatApproval(approvalId, platformId);
          } else {
            log.warn('Webchat: ask_question card missing questionId — approval not indexed', {
              platformId,
            });
          }
          pushApprovalToUser(approverUserId, content);
        } else {
          log.warn('Webchat: non-ask_question delivery to approval inbox dropped', {
            platformId,
            kind: typeof content === 'object' ? (content as { type?: string }).type : typeof content,
          });
        }
        return undefined;
      }

      const roomId = platformId;
      const room = await getWebchatRoom(roomId);
      if (!room) {
        log.warn('Webchat deliver: unknown room', { roomId });
        return undefined;
      }
      // The producing agent: delivery.ts's senderAgentGroupId is ground truth
      // (it polled that session's outbound.db); the heuristic is a fallback.
      let producer = await (message.senderAgentGroupId ? lookupAgentForMessage(message.senderAgentGroupId) : null);
      if (!producer) producer = await findActiveAgentForWebchatRoom(roomId);
      const senderName = producer?.name ?? agentDisplayName();
      const text = extractText(message);
      // The reply belongs to the producing session's thread. The session key
      // (null = main) maps back to the stored/UI thread id.
      // roomId lets this reject a per-member session key masquerading as a
      // thread id (see sessionKeyToThread) instead of minting a phantom thread.
      const storeThread = await sessionKeyToThread(threadId, roomId);
      const resetsAt = limitResetsAtOf(message.content);
      const storedMessageId = await storeAgentDelivery(server, {
        key: deliveryKey(message.senderSessionId, roomId, storeThread, message.content),
        roomId,
        senderName,
        text,
        files: message.files,
        thread: storeThread,
        limitResetsAt: resetsAt,
        servedModel: servedModelOf(message.content),
      });
      // A limit notice schedules its own retry; the notice offers Cancel.
      if (storedMessageId && resetsAt != null)
        await autoScheduleLimitRetry(roomId, storedMessageId).catch((err) =>
          log.warn('Webchat: automatic limit retry failed', { roomId, err: String(err) }),
        );
      // Awaited so the turn's trace links this reply before the same tick reads its 'done'.
      if (storedMessageId)
        await recordTurnMessage(
          message.senderSessionId,
          storedMessageId,
          failureNoticeText(message.content),
          roomId,
        ).catch((err) => log.warn('Turn trace link failed', { roomId, err: String(err) }));
      // A rate-limit notice: resume the session after the reset, unless the
      // thread's limit retry already re-sends a person's message then.
      if (resetsAt != null && storedMessageId && message.senderSessionId && message.senderAgentGroupId)
        void limitRetryPending(roomId, storeThread)
          .then((pending) =>
            pending
              ? undefined
              : queueRateLimitResume({
                  agentGroupId: message.senderAgentGroupId!,
                  sessionId: message.senderSessionId!,
                  resetsAt,
                }),
          )
          .catch((err) => log.warn('Rate limit: resume check failed', { roomId, err: String(err) }));
      // Loop-back fan-out: re-enter the router so other wired agents in this
      // room can react to the producer's text (matches the "agents talk in
      // the room" mental model). Guarded by:
      //   • self-exclusion in router (the producer never re-engages itself)
      //   • prime-skip in router  (catch-all wirings don't fire on agent posts)
      //   • per-room rate limit   (circuit breaker against pathological chains)
      // Skipped when producer can't be resolved or there's no text payload
      // (files alone don't trigger — no @-mention to match against).
      if (adapterConfig && producer && text !== null && text.length > 0 && shouldLoopBack(roomId)) {
        const senderAgentGroupId = producer.id;
        const loopbackId =
          storedMessageId ?? `webchat-loopback-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        // Attribution via `author.fullName`/`userName`, which the senderResolver
        // ignores for identity: a plain `sender` would create a
        // `webchat:<AgentName>` pseudo-user row on every loop-back.
        void Promise.resolve(
          adapterConfig.onInbound(roomId, threadId, {
            id: loopbackId,
            kind: 'chat',
            content: {
              text,
              author: { fullName: senderName, userName: senderName },
              senderAgentGroupId,
            },
            timestamp: new Date().toISOString(),
            isMention: false,
            isGroup: true,
            senderAgentGroupId,
          }),
        ).catch((err) => log.error('Webchat loop-back inbound failed', { roomId, err }));
      }
      return undefined;
    },

    async setTyping(platformId, _threadId, _status, _statusKind, agentName): Promise<void> {
      if (!server) return;
      server.broadcast(platformId, {
        type: 'typing',
        room_id: platformId,
        // Prefer the actual typing agent's name (multi-agent rooms); fall back to
        // the room's default agent for older callers that don't pass it.
        identity: agentName || (await senderForRoom(platformId)),
        identity_type: 'agent',
        is_typing: true,
      });
    },
    async sendStatus(platformId, _threadId, status: AgentActivityStatus): Promise<void> {
      if (!server) return;
      // Redact before broadcast — tool targets (file paths, commands) and
      // reasoning summaries can echo secrets. The whole room sees this frame.
      const redact = (s: string | null): string | null => (s == null ? null : redactSensitiveData(s));
      // Track turn lifecycle so a client that re-joins mid-turn can replay the
      // bubble (a leave→return otherwise loses it — status frames are ephemeral
      // and room-scoped). Fall back to a stable key when the frame is unnamed.
      const turnAgent = status.agentName ?? '';
      if (status.kind === 'start') recordTurnStart(platformId, turnAgent);
      else if (status.kind === 'done' || status.kind === 'stalled') recordTurnEnd(platformId, turnAgent);
      const text = redact(status.text);
      const detail = redact(status.detail);
      server.broadcast(platformId, {
        type: 'status',
        room_id: platformId,
        agent_name: status.agentName ?? null,
        event: status.kind,
        text,
        detail,
      });
      // Durable copy of the same (already-redacted) frame — the live broadcast
      // is ephemeral and room-scoped; this is what survives the turn for the
      // 30-day store and click-to-expand. Fire-and-forget: never delay the feed.
      void recordActivity({
        roomId: platformId,
        agentName: status.agentName ?? null,
        kind: status.kind,
        text,
        detail,
        createdAt: Date.now(),
      });
    },
  };

  return adapter;
}

// Per-room circuit breaker for loop-back chains that escape self-exclusion and
// prime-skip (two agents @-mentioning each other): 30 events / 60s per room
// lets multi-hop conversations through and clips infinite ping-pong.
const LOOPBACK_WINDOW_MS = 60_000;
const LOOPBACK_MAX_PER_WINDOW = 30;
const loopbackHistory = new Map<string, number[]>();

function shouldLoopBack(roomId: string): boolean {
  const now = Date.now();
  const cutoff = now - LOOPBACK_WINDOW_MS;
  const recent = (loopbackHistory.get(roomId) ?? []).filter((t) => t >= cutoff);
  if (recent.length >= LOOPBACK_MAX_PER_WINDOW) {
    log.warn('Webchat: loop-back rate limit hit, dropping agent fan-out', {
      roomId,
      windowMs: LOOPBACK_WINDOW_MS,
      cap: LOOPBACK_MAX_PER_WINDOW,
    });
    loopbackHistory.set(roomId, recent);
    return false;
  }
  recent.push(now);
  loopbackHistory.set(roomId, recent);
  return true;
}

/** Exact lookup of the producing agent by id; null if it vanished before delivery. */
async function lookupAgentForMessage(agentGroupId: string): Promise<WebchatRoomAgent | null> {
  const ag = await getAgentGroup(agentGroupId);
  return ag ? { id: ag.id, name: ag.name, folder: ag.folder } : null;
}

function extractText(message: OutboundMessage): string | null {
  const content = message.content as Record<string, unknown> | string | undefined;
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object' && typeof content.text === 'string') {
    return content.text;
  }
  return null;
}

function agentDisplayName(): string {
  return process.env.AGENT_DISPLAY_NAME || 'Agent';
}

/**
 * The agent display name for a room (findActiveAgentForWebchatRoom), else
 * AGENT_DISPLAY_NAME or 'Agent'.
 */
async function senderForRoom(roomId: string): Promise<string> {
  const agent = await findActiveAgentForWebchatRoom(roomId);
  return agent?.name || agentDisplayName();
}

registerChannelAdapter('webchat', {
  factory: () => (isEnabled() ? createAdapter() : null),
});

// Lenient output + prompt for Ollama-backed groups (see ./ollama-lenient.ts).
// The prepare hook is a safety net; the cache is primed at boot and refreshed
// on every model write, because the augmentor runs before prepare hooks.
registerSessionPrepareHook((agentGroupId) => refreshOllamaLenient(agentGroupId));
// The router's route through the gateway: re-attach OneCLI's container to the
// router's network if a recreate dropped it (cloud-models.ts; throttled, no-op without cloud models).
registerSessionPrepareHook(() => ensureRouterNetwork());
// The router's key goes only to agents whose model it serves; a model change applies at the next spawn.
registerSessionPrepareHook((agentGroupId) => syncRouterSecretHold(agentGroupId));
registerContainerConfigAugmentor((agentGroupId) =>
  isOllamaLenient(agentGroupId) ? { lenientOutput: true, lenientPrompt: true } : {},
);
// A model on another machine: direct, or through its relay behind the egress filter (model-relay.ts).
registerSessionPrepareHook((agentGroupId) => refreshRemoteModelSettings(agentGroupId));
// OpenCode's per-agent window and model URL. The env seam is sync: the prepare hook stages, the resolver reads.
const openCodeEnv = stagedEnv(openCodeSpawnEnv);
registerSessionPrepareHook((agentGroupId) => openCodeEnv.prepare(agentGroupId));
registerContainerEnvResolver((agentGroupId) => openCodeEnv.resolve(agentGroupId));

// Auto-default the learning classifier to the agent's OWN model when it runs on
// a local endpoint (ollama/openai-compatible) — zero setup. Claude agents have
// no local endpoint, so this returns null and the runner keeps the busy-turn
// heuristic. An explicit Settings override still wins (see container-config.ts).
registerLearningClassifierResolver(async (agentGroupId) =>
  classifierParamsForModel(await getEffectiveModelForAgent(agentGroupId)),
);

// Side-channel a2a visibility: a read-only copy of each routed message in every
// room both agents share. The observer wrapper isolates failures from routing.
// The route's sessions (the seam passes them): the copy lands in the
// originating thread, else main.
registerA2aRouteObserver(({ fromAgentGroupId, toAgentGroupId, content, sourceSessionId, targetSessionId }) => {
  surfaceA2aMessage(fromAgentGroupId, toAgentGroupId, content, [sourceSessionId, targetSessionId]).catch((err) =>
    log.warn('a2a surface failed', { err: String(err) }),
  );
});

// A model switch the agent's admins asked for: approved as them, no card.
registerApprovalIntercept((approvalId, session) => approveAdminModelSwitch(approvalId, session));

// Optional LLM approval pre-judge (off by default): may auto-approve an opted-in
// low-stakes action via the human Approve path. Returning true skips the card.
registerApprovalIntercept((approvalId, session, question) => maybePrejudgeApproval(approvalId, session, question));

// A session-less card (no agent behind it, e.g. widening who may open an app)
// lives only in approver inboxes: clear it there the same way.
onSessionlessApprovalResolved(async (approvalId, _outcome, resolvedByUserId) => {
  const indexed = await getWebchatApprovalInboxes(approvalId);
  for (const platformId of indexed) {
    const userId = userForApprovalInbox(platformId);
    if (userId) pushApprovalResolvedToUser(userId, approvalId, resolvedByUserId);
  }
  if (indexed.length > 0) await deleteWebchatApprovalIndex(approvalId);
});

// Fan-out cleanup: on resolve, push `approval_resolved` to every inbox that got
// the card (the live clear; offline admins refetch), then drop the index rows.
registerApprovalResolvedHandler(async (event) => {
  const approvalId = event.approval.approval_id;
  const resolvedByUserId = event.userId;
  const indexed = await getWebchatApprovalInboxes(approvalId);
  for (const platformId of indexed) {
    const userId = userForApprovalInbox(platformId);
    if (userId) {
      // An approver inbox — clear the card from that admin's inbox.
      pushApprovalResolvedToUser(userId, approvalId, resolvedByUserId);
    } else {
      // The agent's room: the card turns into its outcome (who, which way, the
      // result's summary), re-broadcast so open clients replace it in place.
      await markRoomApprovalResolved(approvalId, resolvedByUserId);
      const card = await patchApprovalCard(approvalId, await resolvedPatch(event), 'approval_resolved');
      if (card) {
        await broadcast(platformId, { type: 'message', ...card });
        // An expiry also says so at the bottom of the room, with "Send again".
        if (event.userId === EXPIRY_USER) {
          const title = event.approval.title || 'Approval';
          const notice = await storeApprovalNotice(card, expiredNotice(approvalId, title));
          if (notice) await broadcast(platformId, { type: 'message', ...notice });
        }
      }
    }
  }
  if (indexed.length > 0) await deleteWebchatApprovalIndex(approvalId);
});

/** Seam listeners are called synchronously: run an async one and log its failure. */
const asyncListener =
  <E>(name: string, fn: (e: E) => Promise<void>) =>
  (e: E): void => {
    fn(e).catch((err) => log.error(`${name} listener failed`, { err }));
  };

// Surface an ACTIONABLE approval card into the requesting agent's own room (in
// addition to the per-approver inboxes), so admins can act without hunting in
// the Approvals inbox. The room is also indexed so the resolved-listener above
// clears the card on first response. Best-effort; webchat rooms only.
registerApprovalRequestedListener(
  asyncListener('approvalRequested', async (e) => {
    const mg = await (e.session.messaging_group_id ? getMessagingGroup(e.session.messaging_group_id) : null);
    if (!mg || mg.channel_type !== 'webchat') return;
    const roomId = mg.platform_id;
    // The pre-judge's reasoning for the card. No stored row renders as
    // `unscreened`, never as "screened, nothing found".
    const approvalRow = await getPendingApproval(e.approvalId);
    const createdAt = approvalRow ? Date.parse(approvalRow.created_at) : Date.now();
    const card = await storeWebchatApprovalCard(
      roomId,
      e.agentName ?? 'agent',
      {
        questionId: e.approvalId,
        title: e.title,
        question: e.question,
        options: e.options,
        action: e.action,
        approvers: e.approvers,
        triage: await buildApprovalTriageView(e.approvalId, e.action, approvalRow?.payload ?? ''),
        // Names for "Waiting for …", and when it expires.
        ...(await cardAudience(e.approvers, Number.isFinite(createdAt) ? createdAt : Date.now())),
      },
      // The thread the request came from, as the reply path maps it.
      await sessionKeyToThread(e.session.thread_id, roomId),
    );
    await recordWebchatApproval(e.approvalId, roomId);
    await broadcast(roomId, { type: 'message', ...(await card) });
  }),
);

// The agent is told whether the people who can approve its request are in its
// room (the card is right there) or must find it in Admin → Approvals.
registerApprovalVenue(approversInRoom);
// An expired request in a webchat room can be sent again from its notice.
registerResendSurface(async (session) => {
  const mg = session.messaging_group_id ? await getMessagingGroup(session.messaging_group_id) : null;
  return mg?.channel_type === 'webchat';
});
// About an hour before a card expires, its room is reminded once.
registerModuleSweep('approval-reminders', async () => {
  for (const notice of await sweepApprovalReminders()) {
    await broadcast(notice.room_id, { type: 'message', ...notice });
  }
});

// Learning loop: when an agent proposes a skill, drop an actionable card into
// ITS OWN room — that's where the work happened, so that's where the operator
// should be able to Keep/Discard it (rather than hunting in the Skills tab).
// Best-effort; webchat rooms only.
registerSkillDraftProposedListener(async (e) => {
  const mg = await (e.session.messaging_group_id ? getMessagingGroup(e.session.messaging_group_id) : null);
  if (!mg || mg.channel_type !== 'webchat') return;
  const roomId = mg.platform_id;
  const card = await storeWebchatSkillDraftCard(
    roomId,
    e.agentName,
    {
      draftId: e.draftId,
      skillName: e.skillName,
      description: e.description,
      kind: e.kind,
      targetSkill: e.targetSkill,
      agentGroupId: e.agentGroupId,
      agentName: e.agentName,
    },
    // Session key → UI thread, as the reply path does (no phantom threads).
    await sessionKeyToThread(e.session.thread_id, roomId),
  );
  await broadcast(roomId, { type: 'message', ...(await card) });
});

// Auto-keep (or any non-webchat resolution) still flips the in-room card, so
// the room shows '✅ … kept' instead of dangling actionable buttons for a
// draft that no longer exists.
registerSkillDraftResolvedListener(async (e) => {
  const flipped = await markRoomSkillDraftResolved(e.draftId, e.outcome, e.by);
  if (flipped) await broadcast(flipped.roomId, { type: 'message', ...flipped.message });
});

/**
 * Draft expiry: a pending draft self-discards only when BOTH are true —
 * it's older than 24h, AND its in-room card has scrolled out of the chat
 * (enough newer messages that nobody opening the room sees it). A card still
 * in view stays actionable forever; age alone never kills something a human
 * might be looking at. Drafts with no card at all (non-webchat) expire on age.
 * Discard deletes only the draft — nothing else — so the worst case of a wrong
 * expiry is re-running /learn.
 */
export const DRAFT_EXPIRY_MS = 24 * 60 * 60 * 1000;
export const DRAFT_SCROLLED_AWAY_MESSAGES = 30;

export function draftHasExpired(ageMs: number, card: { newerMessages: number } | null): boolean {
  if (ageMs < DRAFT_EXPIRY_MS) return false;
  if (card === null) return true; // no card anywhere — nothing keeps it in view
  return card.newerMessages >= DRAFT_SCROLLED_AWAY_MESSAGES;
}

export async function sweepExpiredSkillDrafts(): Promise<number> {
  let expired = 0;
  for (const d of await listSkillDrafts()) {
    const age = Date.now() - d.created_at;
    if (!draftHasExpired(age, await skillDraftCardPosition(d.id))) continue;
    if (!(await resolveSkillDraft(d.id, 'discarded'))) continue;
    expired++;
    const flipped = await markRoomSkillDraftResolved(d.id, 'discarded', 'expired');
    if (flipped) await broadcast(flipped.roomId, { type: 'message', ...flipped.message });
    log.info('Skill draft expired', { id: d.id, skill: d.skill_name, ageHours: Math.round(age / 3_600_000) });
  }
  return expired;
}

let draftExpiryTimer: ReturnType<typeof setInterval> | null = null;
let activityPruneTimer: ReturnType<typeof setInterval> | undefined;
let mcpHealthTimer: ReturnType<typeof setInterval> | null = null;
