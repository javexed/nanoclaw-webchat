// ── Swipe between rooms: the decisions ──────────────────────────────────────
// On a touch screen, a sideways swipe across the transcript opens the next
// room (swipe left) or the previous one (swipe right), in the sidebar's order:
// pinned rooms, then the rest, as sorted and filtered there. It stops at either
// end rather than wrapping.
//
// A swipe is fast, long and mostly sideways, so a scroll, a tap or a slow drag
// is never one. It is ignored where sideways movement already means something:
// in a field, in anything that scrolls sideways (code blocks, wide tables), with
// text selected, or from a screen edge, where the OS has its own gestures.
// The listeners live in room-swipe-wire.ts.

export type SwipeDir = 'next' | 'prev';

/** Sideways travel a swipe needs, in px. */
export const SWIPE_MIN_PX = 80;
/** How much more sideways than vertical it must be. */
export const SWIPE_RATIO = 2;
/** A slower drag is not a swipe. */
export const SWIPE_MAX_MS = 600;
/** Touches starting this close to a screen edge belong to the OS. */
export const EDGE_PX = 24;

/** The swipe a gesture makes, or null. Left (negative dx) is "next". */
export function swipeDirection(dx: number, dy: number, ms: number): SwipeDir | null {
  if (ms > SWIPE_MAX_MS) return null;
  if (Math.abs(dx) < SWIPE_MIN_PX) return null;
  if (Math.abs(dx) < SWIPE_RATIO * Math.abs(dy)) return null;
  return dx < 0 ? 'next' : 'prev';
}

/** The room a swipe opens from `current`, or null at either end. */
export function neighbourRoom(order: readonly string[], current: string | null, dir: SwipeDir): string | null {
  if (!current) return null;
  const i = order.indexOf(current);
  if (i < 0) return null;
  const j = dir === 'next' ? i + 1 : i - 1;
  return j >= 0 && j < order.length ? order[j] : null;
}
