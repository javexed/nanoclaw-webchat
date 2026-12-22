// ── Swipe between rooms: the listeners ──────────────────────────────────────
// The decisions are in room-swipe.ts.
import { $ } from '../core/dom.js';
import { state } from '../core/state.js';
import { roomNavOrder } from './room-list-state.js';
import { EDGE_PX, neighbourRoom, swipeDirection } from './room-swipe.js';
import { joinRoom } from './rooms.js';

/** Where a swipe must not start: fields, the composer, and anything that scrolls sideways. */
function sidewaysTaken(target: Element | null): boolean {
  for (let el = target as HTMLElement | null; el && el.id !== 'messages'; el = el.parentElement) {
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable) return true;
    if (el.scrollWidth > el.clientWidth + 1) {
      const ox = getComputedStyle(el).overflowX;
      if (ox === 'auto' || ox === 'scroll') return true;
    }
  }
  return false;
}

/** Swipe handling on the transcript. */
export function wireRoomSwipe(): void {
  const messages = $('#messages');
  if (!messages) return;
  let start: { x: number; y: number; t: number } | null = null;
  messages.addEventListener(
    'touchstart',
    (e) => {
      const t = e.touches[0];
      start =
        e.touches.length === 1 &&
        t.clientX > EDGE_PX &&
        t.clientX < window.innerWidth - EDGE_PX &&
        !sidewaysTaken(e.target as Element)
          ? { x: t.clientX, y: t.clientY, t: Date.now() }
          : null;
    },
    { passive: true },
  );
  messages.addEventListener(
    'touchend',
    (e) => {
      const s = start;
      start = null;
      const t = e.changedTouches[0];
      if (!s || !t) return;
      if (!window.getSelection()?.isCollapsed) return;
      const dir = swipeDirection(t.clientX - s.x, t.clientY - s.y, Date.now() - s.t);
      if (!dir) return;
      const id = neighbourRoom(roomNavOrder.value, state.currentRoom, dir);
      if (!id) return;
      const room = state.lastRoomsList.find((r: any) => r.id === id);
      // Open the room where it was last left, as the sidebar does on a reload.
      let thread: string | null = null;
      try {
        thread = localStorage.getItem('lastThread:' + id);
      } catch {}
      joinRoom(id, room?.name, undefined, thread && thread !== 'main' ? thread : undefined);
    },
    { passive: true },
  );
}
