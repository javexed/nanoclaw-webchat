import { describe, expect, it, vi } from 'vitest';

import { isStrayPageScroll, isTextEntry, refocusTextEntry, releaseTextFocus, tapFocusAction } from './resume-focus.js';

describe('isTextEntry', () => {
  it('counts the fields that raise a keyboard', () => {
    expect(isTextEntry({ tagName: 'TEXTAREA' })).toBe(true);
    expect(isTextEntry({ tagName: 'INPUT', type: 'text' })).toBe(true);
    expect(isTextEntry({ tagName: 'INPUT', type: 'search' })).toBe(true);
    expect(isTextEntry({ tagName: 'INPUT', type: '' })).toBe(true);
    expect(isTextEntry({ tagName: 'DIV', isContentEditable: true })).toBe(true);
  });

  it('leaves controls with no caret alone', () => {
    expect(isTextEntry({ tagName: 'INPUT', type: 'checkbox' })).toBe(false);
    expect(isTextEntry({ tagName: 'INPUT', type: 'range' })).toBe(false);
    expect(isTextEntry({ tagName: 'BUTTON' })).toBe(false);
    expect(isTextEntry({ tagName: 'BODY' })).toBe(false);
    expect(isTextEntry(null)).toBe(false);
  });
});

describe('releaseTextFocus', () => {
  it('blurs a focused text field so the next tap focuses it afresh', () => {
    const blur = vi.fn();
    expect(releaseTextFocus({ tagName: 'TEXTAREA', blur })).toBe(true);
    expect(blur).toHaveBeenCalledOnce();
  });

  it('does nothing when focus is not on a text field', () => {
    const blur = vi.fn();
    expect(releaseTextFocus({ tagName: 'BUTTON', blur })).toBe(false);
    expect(blur).not.toHaveBeenCalled();
    expect(releaseTextFocus(undefined)).toBe(false);
  });
});

describe('refocusTextEntry', () => {
  it('blurs then focuses a text field, keeping the scroll where it is', () => {
    const calls: string[] = [];
    const el = {
      tagName: 'TEXTAREA',
      blur: () => calls.push('blur'),
      focus: (o?: { preventScroll?: boolean }) => calls.push(`focus:${o?.preventScroll}`),
    };
    expect(refocusTextEntry(el)).toBe(true);
    expect(calls).toEqual(['blur', 'focus:true']);
  });

  it('ignores anything without a caret', () => {
    const focus = vi.fn();
    expect(refocusTextEntry({ tagName: 'BUTTON', focus })).toBe(false);
    expect(focus).not.toHaveBeenCalled();
  });
});

describe('tapFocusAction', () => {
  it('focuses a field the tap did not focus (iOS skipped the click)', () => {
    expect(tapFocusAction(false, false, 0)).toBe('focus');
  });

  it('re-focuses a field that already had focus (keyboard dropped)', () => {
    expect(tapFocusAction(true, true, 2)).toBe('refocus');
  });

  it('leaves a field the tap focused normally alone', () => {
    expect(tapFocusAction(false, true, 0)).toBe('none');
  });

  it('ignores a drag that started on the field', () => {
    expect(tapFocusAction(false, false, 40)).toBe('none');
    expect(tapFocusAction(true, true, 40)).toBe('none');
  });
});

describe('isStrayPageScroll', () => {
  it('puts back a page left scrolled with no field focused', () => {
    expect(isStrayPageScroll(0, 395, { tagName: 'BODY' })).toBe(true);
    expect(isStrayPageScroll(0, 61, null)).toBe(true);
  });

  it('leaves the scroll iOS made to show a focused field', () => {
    expect(isStrayPageScroll(0, 395, { tagName: 'TEXTAREA' })).toBe(false);
  });

  it('does nothing for a page at the top', () => {
    expect(isStrayPageScroll(0, 0, { tagName: 'BODY' })).toBe(false);
  });
});
