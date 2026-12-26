import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearScrollRequest, requestScrollRestore, scrollRequestFor } from './scrollRequest';

afterEach(() => {
  clearScrollRequest();
  vi.useRealTimers();
});

describe('scroll restore requests', () => {
  it('answers for the URL asked, and only that one', () => {
    requestScrollRestore('/search?q=toxic', 480);
    expect(scrollRequestFor('/search?q=toxic')).toBe(480);
    expect(scrollRequestFor('/search?q=other')).toBeUndefined();
    // Read twice (Strict Mode mounts twice): still there until cleared.
    expect(scrollRequestFor('/search?q=toxic')).toBe(480);
    clearScrollRequest('/search?q=other');
    expect(scrollRequestFor('/search?q=toxic')).toBe(480);
    clearScrollRequest('/search?q=toxic');
    expect(scrollRequestFor('/search?q=toxic')).toBeUndefined();
  });

  it('asks nothing for the top or a bad number', () => {
    for (const top of [0, -5, Number.NaN]) {
      requestScrollRestore('/search?q=a', top);
      expect(scrollRequestFor('/search?q=a')).toBeUndefined();
    }
  });

  it('runs out, so a click that never got there cannot fire later', () => {
    vi.useFakeTimers();
    requestScrollRestore('/search?q=a', 100);
    vi.advanceTimersByTime(3500);
    expect(scrollRequestFor('/search?q=a')).toBeUndefined();
  });
});
