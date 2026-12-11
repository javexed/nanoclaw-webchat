/**
 * A model server that serves one model at a time (the DGX Sparks): which one
 * it serves, loading another, and a notice instead of an error for an agent
 * whose model is not the loaded one.
 *
 * The server runs a small control service (spark-control: GET /status,
 * POST /switch, bearer token). Configured install-wide:
 *   NANOCLAW_MODEL_CONTROL_URL         e.g. http://100.96.0.10:8001
 *   NANOCLAW_MODEL_CONTROL_TOKEN_FILE  host file holding the token (never given to agents)
 * A roster model is "controlled" when its endpoint has the control URL's host
 * and the service lists its model id. Anything else is untouched: no status,
 * no gate. The gate fails open: a control service that does not answer never
 * blocks a turn.
 */
import fs from 'fs';

import { readEnvFile } from '../../env.js';
import { log } from '../../log.js';
import { registerTurnGate } from '../../seam/index.js';
import { resolveSession, writeOutboundDirect } from '../../session-manager.js';
import { getEffectiveModelForAgent, listWebchatModels, type WebchatModel } from './db.js';

export type Serving = 'ready' | 'loading' | 'off';
export interface ControlStatus {
  serving: string | null;
  state: 'ready' | 'loading' | 'stopped';
  models: string[];
}

const STATUS_MAX_AGE_MS = 30_000;
const NOTICE_DEDUPE_MS = 5 * 60_000;

function config(): { url: string; token: string } | null {
  const env = readEnvFile(['NANOCLAW_MODEL_CONTROL_URL', 'NANOCLAW_MODEL_CONTROL_TOKEN_FILE']);
  const url = (process.env.NANOCLAW_MODEL_CONTROL_URL ?? env.NANOCLAW_MODEL_CONTROL_URL ?? '')
    .trim()
    .replace(/\/+$/, '');
  const file = (process.env.NANOCLAW_MODEL_CONTROL_TOKEN_FILE ?? env.NANOCLAW_MODEL_CONTROL_TOKEN_FILE ?? '').trim();
  if (!url || !file) return null;
  try {
    const token = fs.readFileSync(file, 'utf8').trim();
    return token ? { url, token } : null;
  } catch {
    return null;
  }
}

function hostOf(url: string | null | undefined): string | null {
  try {
    return url ? new URL(url).hostname : null;
  } catch {
    return null;
  }
}

let cached: { at: number; status: ControlStatus | null } | null = null;
let inflight: Promise<ControlStatus | null> | null = null;

/** The control service's status, cached briefly; null when unconfigured or not answering. */
export async function controlStatus(maxAgeMs = STATUS_MAX_AGE_MS): Promise<ControlStatus | null> {
  if (cached && Date.now() - cached.at < maxAgeMs) return cached.status;
  if (inflight) return inflight;
  const cfg = config();
  if (!cfg) return null;
  inflight = (async () => {
    let status: ControlStatus | null = null;
    try {
      const r = await fetch(`${cfg.url}/status`, {
        headers: { authorization: `Bearer ${cfg.token}` },
        signal: AbortSignal.timeout(4000),
      });
      if (r.ok) status = (await r.json()) as ControlStatus;
    } catch {
      /* not answering: unknown */
    }
    cached = { at: Date.now(), status };
    return status;
  })().finally(() => (inflight = null));
  return inflight;
}

/** For tests: forget the cached status. */
export function forgetControlStatus(): void {
  cached = null;
}

function controlled(model: Pick<WebchatModel, 'endpoint' | 'model_id'>, st: ControlStatus | null): boolean {
  const cfg = config();
  if (!cfg || !st) return false;
  return hostOf(model.endpoint) === hostOf(cfg.url) && st.models.includes(model.model_id);
}

/** Serving state of a roster model on its control service; null when it has none (or it is not answering). */
export async function servingState(model: Pick<WebchatModel, 'endpoint' | 'model_id'>): Promise<Serving | null> {
  const st = await controlStatus();
  if (!controlled(model, st)) return null;
  if (st!.serving !== model.model_id) return 'off';
  return st!.state === 'ready' ? 'ready' : 'loading';
}

/** Ask the control service to load this model (it stops the one it serves). */
export async function loadOnServer(
  model: Pick<WebchatModel, 'endpoint' | 'model_id'>,
): Promise<{ ok: true; serving: Serving | null } | { error: string }> {
  const cfg = config();
  const st = await controlStatus(0);
  if (!cfg || !controlled(model, st)) return { error: 'This model cannot be loaded from here' };
  try {
    const r = await fetch(`${cfg.url}/switch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: model.model_id }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) {
      const body = (await r.json().catch(() => ({}))) as { error?: string };
      return { error: body.error ?? `Model server said ${r.status}` };
    }
  } catch (err) {
    return { error: `Model server not reachable: ${String((err as Error)?.message ?? err).slice(0, 120)}` };
  }
  forgetControlStatus();
  log.info('Model control: load requested', { model: model.model_id });
  return { ok: true, serving: await servingState(model) };
}

/** The notice a room gets instead of an error, or null when the model is usable. */
export async function notLoadedNotice(model: WebchatModel): Promise<string | null> {
  const state = await servingState(model);
  if (state === null || state === 'ready') return null;
  if (state === 'loading') return `${model.name} is still loading. Try again in a few minutes.`;
  const st = await controlStatus();
  const current = st?.serving ? (await listWebchatModels()).find((m) => m.model_id === st.serving)?.name : null;
  return `${model.name} isn't loaded right now${current ? ` (${current} is)` : ''}. An owner or admin can load it in Settings → Models.`;
}

const noticeSentAt = new Map<string, number>();

// The veto (seam contract: core records the drop; the notice is ours). Only a
// delivery that would wake the agent: context for an agent not addressed
// still lands. One notice per room and agent within the dedupe window.
registerTurnGate(async (mg, agentGroupId, _userId, wake) => {
  if (!wake) return null;
  const model = await getEffectiveModelForAgent(agentGroupId);
  if (!model) return null;
  const text = await notLoadedNotice(model);
  if (!text) return null;
  const key = `${mg.id}:${agentGroupId}`;
  if (Date.now() - (noticeSentAt.get(key) ?? 0) > NOTICE_DEDUPE_MS) {
    noticeSentAt.set(key, Date.now());
    try {
      const session = (await resolveSession(agentGroupId, mg.id, null, 'shared')).session;
      await writeOutboundDirect(agentGroupId, session.id, {
        id: `model-not-loaded-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        kind: 'chat',
        platformId: mg.platform_id,
        channelType: mg.channel_type,
        threadId: null,
        content: JSON.stringify({ text }),
      });
    } catch {
      /* the notice is cosmetic next to the veto */
    }
  }
  return { reason: 'model-not-loaded' };
});
