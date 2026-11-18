// Releasing text focus when a touch device leaves or returns to the app.
//
// iOS home-screen apps: if the composer has focus (keyboard up) when you switch
// to another app, it comes back still focused but with no keyboard. Tapping an
// already-focused field does nothing, so you can scroll but never type again
// until the app is relaunched. Blurring on the way out — and again on the way
// back, in case iOS froze the page before the first blur ran — means the next
// tap focuses the field afresh and the keyboard opens. A draft is untouched;
// blur keeps the field's value.

/** Input types that take typed text (and so raise the soft keyboard). */
const TEXT_INPUT_TYPES = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'password', 'number']);

interface FocusLike {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
  blur?: () => void;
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
