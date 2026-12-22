// ── Outbox: messages sent while disconnected ────────────────────────────────
// A message sent while the socket is down waits here, in order, and goes out
// once the socket is back and has joined that message's room and thread: after
// ws.ts's rejoin, joinRoom, or a thread switch. The server handles a socket's
// frames in arrival order, so a send right after its join lands in that thread,
// and it drops a repeated client_id, so a message never posts twice.
//
// In memory only: a reload drops the queue, as it drops an unsent draft.
import { state } from '../core/state.js';

export interface QueuedSend {
  clientId: string;
  roomId: string;
  threadId: string;
  text: string;
}

/** The status a queued message shows until it goes out. */
export const QUEUED_STATUS = 'Waiting to send';

const queue: QueuedSend[] = [];

export function queueSend(q: QueuedSend): void {
  queue.push(q);
}

export function queuedSends(): readonly QueuedSend[] {
  return queue;
}

/** Remove and return the room thread's queued messages, oldest first. */
export function takeQueuedFor(roomId: string, threadId: string): QueuedSend[] {
  const out: QueuedSend[] = [];
  for (let i = 0; i < queue.length;) {
    const q = queue[i];
    if (q.roomId === roomId && q.threadId === threadId) {
      out.push(q);
      queue.splice(i, 1);
    } else i++;
  }
  return out;
}

/**
 * Send what is queued for the open room and thread. Call it right after a
 * join goes out on an open socket. Each message's bubble moves from
 * "Waiting to send" to the sent tick; its echo then upgrades it as usual.
 */
export function flushOutbox(): number {
  const ws = state.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN || !state.currentRoom) return 0;
  const due = takeQueuedFor(state.currentRoom, state.currentThread || 'main');
  for (const q of due) {
    ws.send(JSON.stringify({ type: 'message', content: q.text, client_id: q.clientId, thread_id: q.threadId }));
    const row = state.pendingMessages.get(q.clientId);
    if (row) row.status = '✓';
  }
  return due.length;
}

/** Tests only. */
export function clearOutbox(): void {
  queue.length = 0;
}
