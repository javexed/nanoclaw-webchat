import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// state.ts reads browser storage as it loads; these tests run in Node.
vi.hoisted(() => {
  const store = () => {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
      removeItem: (k: string) => void m.delete(k),
    };
  };
  const g = globalThis as Record<string, unknown>;
  g.sessionStorage ??= store();
  g.localStorage ??= store();
});

import { state } from '../core/state.js';
import { QUEUED_STATUS, clearOutbox, flushOutbox, queueSend, queuedSends, takeQueuedFor } from './outbox.js';

const OPEN = 1;
let sent: Array<Record<string, unknown>>;

function socket(readyState: number) {
  return { readyState, send: (s: string) => void sent.push(JSON.parse(s)) } as unknown as WebSocket;
}

beforeEach(() => {
  (globalThis as { WebSocket?: unknown }).WebSocket ??= { OPEN };
  sent = [];
  clearOutbox();
  state.pendingMessages.clear();
  state.currentRoom = 'room-1';
  state.currentThread = 'main';
});

afterEach(() => {
  state.ws = null as unknown as WebSocket;
});

describe('takeQueuedFor', () => {
  it("returns one room thread's messages oldest first, and keeps the rest", () => {
    queueSend({ clientId: 'a', roomId: 'room-1', threadId: 'main', text: 'one' });
    queueSend({ clientId: 'b', roomId: 'room-2', threadId: 'main', text: 'elsewhere' });
    queueSend({ clientId: 'c', roomId: 'room-1', threadId: 't1', text: 'thread' });
    queueSend({ clientId: 'd', roomId: 'room-1', threadId: 'main', text: 'two' });
    expect(takeQueuedFor('room-1', 'main').map((q) => q.text)).toEqual(['one', 'two']);
    expect(queuedSends().map((q) => q.clientId)).toEqual(['b', 'c']);
    expect(takeQueuedFor('room-1', 'main')).toEqual([]);
  });
});

describe('flushOutbox', () => {
  it('waits while the socket is down', () => {
    queueSend({ clientId: 'a', roomId: 'room-1', threadId: 'main', text: 'hi' });
    state.ws = socket(0);
    expect(flushOutbox()).toBe(0);
    expect(sent).toEqual([]);
    expect(queuedSends()).toHaveLength(1);
  });

  it("sends the open thread's messages in order, with their ids, and marks them sent", () => {
    const row = { status: QUEUED_STATUS };
    state.pendingMessages.set('a', row);
    queueSend({ clientId: 'a', roomId: 'room-1', threadId: 'main', text: 'first' });
    queueSend({ clientId: 'b', roomId: 'room-1', threadId: 'main', text: 'second' });
    queueSend({ clientId: 'c', roomId: 'room-1', threadId: 't1', text: 'other thread' });
    state.ws = socket(OPEN);
    expect(flushOutbox()).toBe(2);
    expect(sent).toEqual([
      { type: 'message', content: 'first', client_id: 'a', thread_id: 'main' },
      { type: 'message', content: 'second', client_id: 'b', thread_id: 'main' },
    ]);
    expect(row.status).toBe('✓');
    expect(queuedSends().map((q) => q.clientId)).toEqual(['c']);
  });

  it("sends a thread's messages once that thread is open", () => {
    queueSend({ clientId: 'c', roomId: 'room-1', threadId: 't1', text: 'in t1' });
    state.ws = socket(OPEN);
    expect(flushOutbox()).toBe(0);
    state.currentThread = 't1';
    expect(flushOutbox()).toBe(1);
    expect(sent[0]).toMatchObject({ client_id: 'c', thread_id: 't1' });
  });
});
