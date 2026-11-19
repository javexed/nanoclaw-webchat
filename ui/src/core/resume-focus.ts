// Releasing text focus when a touch device leaves or returns to the app.
//
// iOS home-screen apps: if the composer has focus (keyboard up) when you switch
// to another app, it comes back still focused but with no keyboard. Tapping an
// already-focused field does nothing, so you can scroll but never type again
// until the app is relaunched. Blurring on the way out — and again on the way
// back, in case iOS froze the page before the first blur ran — means the next
// tap focuses the field afresh and the keyboard opens. A draft is untouched;
// blur keeps the field's value.
//
// iOS can also drop the keyboard while the app stays in front (seen when the
// VPN reconnects): the field keeps focus and the window stays sized for a
// keyboard that is gone. Nothing fires for that, so the recovery is on the
// tap: a tap on a field that already has focus re-focuses it inside the
// gesture, which makes iOS raise the keyboard again.
//
// And iOS skips the click of a tap when the page changes on screen during it
// (it reads the tap as a hover). While an agent works, the thinking bubble
// changes constantly, so a tap on the composer often never focuses it: no
// keyboard, however many times you tap. A tap that ends on an unfocused field
// therefore focuses it directly.
//
// The app fills exactly one screen and only its panes scroll, never the page.
// iOS scrolls the page up to show a focused field above the keyboard; switch
// apps at that moment and it can come back still scrolled while drawing as if
// it were not. Taps are then placed that far below what you see, land past
// the content on the bare root, and nothing responds while scrolling still
// works. With no field focused, a scrolled page is always this leftover, so
// it is put back.

/** Input types that take typed text (and so raise the soft keyboard). */
const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'password', 'number']);

interface FocusLike {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
  blur?: () => void;
  focus?: () => void;
}

/** True for an element that holds a text caret: a textarea, a text input, or contenteditable. */
export function isTextEntry(el: FocusLike | null | undefined): boolean {
  if (!el) return false;
  if (el.isContentEditable) return true;
  const tag = (el.tagName ?? '').toUpperCase();
  if (tag === 'TEXTAREA') return true;
  return tag === 'INPUT' && TEXT_INPUT_TYPES.has((el.type ?? '').toLowerCase());
}

/** Blur the focused text field, if there is one. Returns whether it did. */
export function releaseTextFocus(active: FocusLike | null | undefined): boolean {
  if (!isTextEntry(active)) return false;
  active!.blur?.();
  return true;
}

/** Blur then focus a text field, so iOS raises its keyboard. Must run inside a tap. */
export function refocusTextEntry(el: FocusLike | null | undefined): boolean {
  if (!isTextEntry(el)) return false;
  el!.blur?.();
  // No preventScroll: iOS lifts the field above the keyboard by scrolling.
  el!.focus?.();
  return true;
}

/** Finger travel, in CSS px, past which a touch is a scroll or drag, not a tap. */
const TAP_SLOP_PX = 10;

/**
 * What a tap that ended on a text field should do: re-focus a field that had
 * focus (a keyboard iOS dropped), focus one that did not get it (a click iOS
 * skipped), or nothing for a drag or a field that is already fine.
 */
export function tapFocusAction(wasFocused: boolean, isFocused: boolean, movedPx: number): 'refocus' | 'focus' | 'none' {
  if (movedPx > TAP_SLOP_PX) return 'none';
  if (wasFocused) return 'refocus';
  return isFocused ? 'none' : 'focus';
}

/** The page should be put back to the top: it is scrolled and no field holds the keyboard. */
export function isStrayPageScroll(scrollX: number, scrollY: number, active: FocusLike | null | undefined): boolean {
  return (scrollX !== 0 || scrollY !== 0) && !isTextEntry(active);
}
