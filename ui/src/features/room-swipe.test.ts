import { describe, expect, it } from 'vitest';

import { SWIPE_MAX_MS, SWIPE_MIN_PX, neighbourRoom, swipeDirection } from './room-swipe.js';

describe('swipeDirection', () => {
  it('reads a fast sideways swipe: left is next, right is previous', () => {
    expect(swipeDirection(-120, 10, 200)).toBe('next');
    expect(swipeDirection(120, -10, 200)).toBe('prev');
  });

  it('ignores a short move, a slow drag and a mostly vertical one', () => {
    expect(swipeDirection(-(SWIPE_MIN_PX - 1), 0, 200)).toBeNull();
    expect(swipeDirection(-200, 0, SWIPE_MAX_MS + 1)).toBeNull();
    expect(swipeDirection(-120, 70, 200)).toBeNull();
    expect(swipeDirection(0, 300, 200)).toBeNull();
  });
});

describe('neighbourRoom', () => {
  const order = ['pinned', 'a', 'b'];

  it('moves one room along the sidebar order', () => {
    expect(neighbourRoom(order, 'a', 'next')).toBe('b');
    expect(neighbourRoom(order, 'a', 'prev')).toBe('pinned');
  });

  it('stops at either end, and with no room open or one not listed', () => {
    expect(neighbourRoom(order, 'b', 'next')).toBeNull();
    expect(neighbourRoom(order, 'pinned', 'prev')).toBeNull();
    expect(neighbourRoom(order, null, 'next')).toBeNull();
    expect(neighbourRoom(order, 'filtered-out', 'next')).toBeNull();
  });
});
