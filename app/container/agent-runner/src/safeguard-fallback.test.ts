import { describe, it, expect, beforeEach, afterEach } from 'bun:test';

import { initTestSessionDb, closeSessionDb, getInboundDb } from './mailbox/sqlite/connection.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { setContinuation, getContinuation } from './db/session-state.js';
import { MockProvider } from './providers/mock.js';
import { resolveProviderQueryOptions } from './providers/hooks.js';
import type { AgentQuery, ProviderEvent, QueryInput } from './providers/types.js';
import { runPollLoop } from './poll-loop.js';
import {
  fallbackModel,
  isSafeguardBlock,
  rerunNote,
  safeguardNotice,
  SAFEGUARD_NOTICE,
  SAFEGUARD_RERUN_INPUT,
} from './safeguard-fallback.js';

// The text Claude Code put in the failed result on 2026-12-07 (live, Pdf Forms).
const BLOCKED =
  "API Error: Opus 5's safeguards flagged this message (https://www.anthropic.com/legal/aup). This sometimes happens with safe, normal conversations. Claude Code can't respond to this message with Opus 5.\nTry rephrasing the request in a new session or change your model.\nDetails: `[reasoning_extraction]`";

const savedModel = process.env.NANOCLAW_SAFEGUARD_FALLBACK_MODEL;

beforeEach(() => {
  delete process.env.NANOCLAW_SAFEGUARD_FALLBACK_MODEL;
  initTestSessionDb();
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('room', 'Room', 'channel', 'webchat', 'chan-1', NULL)`,
    )
    .run();
});

afterEach(() => {
  closeSessionDb();
  if (savedModel === undefined) delete process.env.NANOCLAW_SAFEGUARD_FALLBACK_MODEL;
  else process.env.NANOCLAW_SAFEGUARD_FALLBACK_MODEL = savedModel;
});

function insertMessage(id: string, text: string) {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, content)
       VALUES (?, 'chat', datetime('now'), 'pending', 'chan-1', 'webchat', ?)`,
    )
    .run(id, JSON.stringify({ sender: 'Alice', text }));
}

const texts = () => getUndeliveredMessages().map((m) => JSON.parse(m.content).text as string);

async function runUntil(provider: MockProvider, condition: () => boolean, timeoutMs = 2000, onTick?: () => void) {
  const controller = new AbortController();
  const loop = Promise.race([
    runPollLoop({ provider, providerName: 'mock', cwd: '/tmp', signal: controller.signal }),
    new Promise<void>((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('aborted')))),
    new Promise<void>((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs)),
  ]);
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs - 200) break;
    onTick?.();
    await new Promise((r) => setTimeout(r, 30));
  }
  controller.abort();
  await loop.catch(() => {});
}

/**
 * The live shape: the refusal is the failed result's TEXT (no error field),
 * and the query stays open for follow-ups afterwards.
 */
class LiveShapeProvider extends MockProvider {
  inputs: QueryInput[] = [];
  constructor(private answer: (input: QueryInput) => 'blocked' | string) {
    super();
  }
  override query(input: QueryInput): AgentQuery {
    this.inputs.push(input);
    const answer = this.answer;
    let ended = false;
    let wake: (() => void) | null = null;
    return {
      push() {},
      end() {
        ended = true;
        wake?.();
      },
      abort() {
        ended = true;
        wake?.();
      },
      events: (async function* (): AsyncGenerator<ProviderEvent> {
        yield { type: 'init', continuation: input.continuation ?? 'sess-main' };
        const a = answer(input);
        if (a === 'blocked') yield { type: 'result', text: BLOCKED, isError: true };
        else {
          yield { type: 'text', text: a };
          yield { type: 'result', text: a };
        }
        while (!ended) await new Promise<void>((r) => (wake = r));
      })(),
    };
  }
}

describe('safeguard helpers', () => {
  it('recognises the refusal and only the refusal', () => {
    expect(isSafeguardBlock(BLOCKED)).toBe(true);
    expect(isSafeguardBlock('No conversation found with session ID: x')).toBe(false);
    expect(isSafeguardBlock(undefined)).toBe(false);
    expect(safeguardNotice(BLOCKED)).toBe(SAFEGUARD_NOTICE);
    expect(safeguardNotice('kaboom')).toBeNull();
  });

  it('defaults to sonnet; empty turns the rerun off', () => {
    expect(fallbackModel()).toBe('sonnet');
    expect(rerunNote()).toBe("Blocked by Anthropic's safety filter. Answering with Sonnet.");
    process.env.NANOCLAW_SAFEGUARD_FALLBACK_MODEL = '';
    expect(fallbackModel()).toBe('');
  });

  it('sets the model only on the rerun query', () => {
    expect(resolveProviderQueryOptions({ prompt: 'x', cwd: '/tmp' }).model).toBeUndefined();
    const opts = resolveProviderQueryOptions({ prompt: 'x', cwd: '/tmp', moduleInput: { [SAFEGUARD_RERUN_INPUT]: true } });
    expect(opts.model).toBe('sonnet');
  });
});

describe('poll loop — safety-filter refusal', () => {
  it('reruns the turn on the fallback model in the same conversation', async () => {
    insertMessage('m1', 'create the QA environment');
    setContinuation('mock', 'sess-main');
    const provider = new LiveShapeProvider((input) =>
      input.moduleInput?.[SAFEGUARD_RERUN_INPUT] ? '<message to="room">QA plan</message>' : 'blocked',
    );

    await runUntil(provider, () => texts().includes('QA plan'));

    expect(texts()).toEqual(["Blocked by Anthropic's safety filter. Answering with Sonnet.", 'QA plan']);
    expect(provider.inputs).toHaveLength(2);
    const rerun = provider.inputs[1]!;
    expect(rerun.continuation).toBe('sess-main');
    expect(rerun.prompt).toBe(provider.inputs[0]!.prompt);
    expect(getContinuation('mock')).toBe('sess-main');
  });

  it('shows the notice when the rerun is refused too', async () => {
    insertMessage('m1', 'hi');
    const provider = new LiveShapeProvider(() => 'blocked');

    await runUntil(provider, () => texts().length >= 2);

    expect(texts()).toEqual(["Blocked by Anthropic's safety filter. Answering with Sonnet.", SAFEGUARD_NOTICE]);
    expect(provider.inputs).toHaveLength(2);
  });

  it('shows only the notice when the fallback is turned off', async () => {
    process.env.NANOCLAW_SAFEGUARD_FALLBACK_MODEL = '';
    insertMessage('m1', 'hi');
    const provider = new LiveShapeProvider(() => 'blocked');

    await runUntil(provider, () => texts().length >= 1);
    await new Promise((r) => setTimeout(r, 150));

    expect(texts()).toEqual([SAFEGUARD_NOTICE]);
    expect(provider.inputs).toHaveLength(1);
  });

  it('reruns a refused follow-up turn with that turn’s prompt', async () => {
    insertMessage('m1', 'first');
    let pushed = false;
    const provider = new MockProvider({}, (prompt, input) => {
      if (input.moduleInput?.[SAFEGUARD_RERUN_INPUT]) return { result: `<message to="room">rerun: ${prompt.includes('second') ? 'second' : 'first'}</message>` };
      if (prompt.includes('second')) return { errorResult: BLOCKED };
      return '<message to="room">first ok</message>';
    });

    await runUntil(
      provider,
      () => texts().some((t) => t.startsWith('rerun:')),
      3000,
      () => {
        if (!pushed && texts().includes('first ok')) {
          pushed = true;
          insertMessage('m2', 'second');
        }
      },
    );

    expect(texts()).toEqual(['first ok', "Blocked by Anthropic's safety filter. Answering with Sonnet.", 'rerun: second']);
  });

  it('a2a turns rerun without the note', async () => {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('peer', 'Peer', 'agent', NULL, NULL, 'ag-peer')`,
      )
      .run();
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, content)
         VALUES ('a1', 'chat', datetime('now'), 'pending', 'ag-peer', 'agent', ?)`,
      )
      .run(JSON.stringify({ sender: 'Peer', text: 'hi' }));
    const provider = new LiveShapeProvider((input) =>
      input.moduleInput?.[SAFEGUARD_RERUN_INPUT] ? '<message to="peer">done</message>' : 'blocked',
    );

    await runUntil(provider, () => texts().includes('done'));

    expect(texts()).toEqual(['done']);
  });
});
