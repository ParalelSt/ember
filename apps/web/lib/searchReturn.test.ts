import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findSearchScroller, onSearchReturn, requestSearchReturn, restoreSearchScroll } from './searchReturn';

const search = { kind: 'search' as const, query: 'toxic', from: 'overlay' as const, scrollTop: 340 };

/** An element whose scroll stops at `max` (how much content there is). */
function box(max: () => number) {
  const el = document.createElement('div');
  let top = 0;
  Object.defineProperty(el, 'scrollTop', {
    get: () => top,
    set: (v: number) => {
      top = Math.min(v, max());
    },
  });
  return el;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
});
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('requestSearchReturn', () => {
  it('reaches every listening search box, and says whether one answered', () => {
    expect(requestSearchReturn(search)).toBe(false);
    const fn = vi.fn();
    const off = onSearchReturn(fn);
    expect(requestSearchReturn(search)).toBe(true);
    expect(fn).toHaveBeenCalledWith(search);
    off();
    expect(requestSearchReturn(search)).toBe(false);
  });
});

describe('findSearchScroller', () => {
  it('prefers the dropdown list\'s inner scroller, then the panel, then the phone sheet body', () => {
    expect(findSearchScroller()).toBeNull();
    document.body.innerHTML = '<div data-testid="search-sheet-scroll"></div>';
    expect(findSearchScroller()?.dataset.testid).toBe('search-sheet-scroll');
    document.body.innerHTML = '<div data-testid="search-dropdown"><div data-testid="search-dropdown-scroll"></div></div>';
    expect(findSearchScroller()?.dataset.testid).toBe('search-dropdown-scroll');
    document.body.innerHTML = '<div data-testid="search-dropdown"></div>';
    expect(findSearchScroller()?.dataset.testid).toBe('search-dropdown');
  });
});

describe('restoreSearchScroll', () => {
  it('keeps trying while the panel opens and the rows arrive, then stops', () => {
    let content = 0;
    let el: HTMLElement | null = null;
    restoreSearchScroll(340, () => el);
    vi.advanceTimersToNextFrame(); // panel not open yet
    el = box(() => content);
    vi.advanceTimersToNextFrame(); // open, still empty
    expect(el.scrollTop).toBe(0);
    content = 1000; // the results land
    vi.advanceTimersToNextFrame();
    expect(el.scrollTop).toBe(340);
    // Done: a later scroll by the listener is left alone.
    el.scrollTop = 20;
    vi.advanceTimersToNextFrame();
    expect(el.scrollTop).toBe(20);
  });

  it('gives way the moment the listener scrolls or types', () => {
    for (const event of [new WheelEvent('wheel'), new KeyboardEvent('keydown', { key: 'a' })]) {
      let content = 0;
      const el = box(() => content);
      restoreSearchScroll(340, () => el);
      vi.advanceTimersToNextFrame();
      window.dispatchEvent(event);
      content = 1000;
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
      expect(el.scrollTop).toBe(0);
    }
  });

  it('gives up after a while when the results never come', () => {
    const find = vi.fn(() => box(() => 0));
    restoreSearchScroll(340, find);
    for (let i = 0; i < 200; i++) vi.advanceTimersToNextFrame();
    expect(find.mock.calls.length).toBeLessThanOrEqual(60);
  });

  it('does nothing for the top of the list', () => {
    const find = vi.fn(() => null);
    restoreSearchScroll(0, find);
    vi.advanceTimersToNextFrame();
    expect(find).not.toHaveBeenCalled();
  });

  it('can be cancelled', () => {
    const el = box(() => 1000);
    const cancel = restoreSearchScroll(340, () => el);
    cancel();
    vi.advanceTimersToNextFrame();
    expect(el.scrollTop).toBe(0);
  });
});
