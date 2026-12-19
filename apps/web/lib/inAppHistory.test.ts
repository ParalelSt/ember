import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canGoBackInApp, leavePage, notePathname, resetInAppHistory } from './inAppHistory';

beforeEach(() => resetInAppHistory());
afterEach(() => vi.unstubAllGlobals());

describe('inAppHistory', () => {
  it('the first page seen has nothing of Ember behind it', () => {
    notePathname('/tabs/x');
    notePathname('/tabs/x');
    expect(canGoBackInApp()).toBe(false);
  });

  it('a page reached after another one was seen was reached in Ember', () => {
    notePathname('/library');
    notePathname('/tabs/x');
    expect(canGoBackInApp()).toBe(true);
  });

  it('ignores a missing pathname', () => {
    notePathname(null);
    notePathname('/tabs/x');
    expect(canGoBackInApp()).toBe(false);
  });

  it('the Navigation API, where there is one, decides', () => {
    notePathname('/library');
    notePathname('/tabs/x');
    vi.stubGlobal('navigation', { canGoBack: false });
    expect(canGoBackInApp()).toBe(false);
    resetInAppHistory();
    vi.stubGlobal('navigation', { canGoBack: true });
    expect(canGoBackInApp()).toBe(true);
  });

  it('leavePage goes Back inside Ember, else home', () => {
    const router = { back: vi.fn(), push: vi.fn() };
    leavePage(router);
    expect(router.push).toHaveBeenCalledWith('/');
    expect(router.back).not.toHaveBeenCalled();
    notePathname('/library');
    notePathname('/tabs/x');
    leavePage(router);
    expect(router.back).toHaveBeenCalledTimes(1);
  });

  it('leavePage takes a fallback for a page opened from outside', () => {
    const router = { back: vi.fn(), push: vi.fn() };
    leavePage(router, '/library');
    expect(router.push).toHaveBeenCalledWith('/library');
    expect(router.back).not.toHaveBeenCalled();
  });
});

import { getTrailOrigin, subscribeTrailOrigin } from './inAppHistory';

describe('trail origin', () => {
  it('remembers the last tab opened and keeps it through sub pages', () => {
    expect(getTrailOrigin()).toBeNull();
    notePathname('/search');
    notePathname('/artist/a1');
    notePathname('/album/b1');
    expect(getTrailOrigin()).toBe('/search');
  });

  it('opening a tab again replaces it', () => {
    notePathname('/search');
    notePathname('/album/b1');
    notePathname('/library');
    expect(getTrailOrigin()).toBe('/library');
  });

  it('ignores Settings and non-tab pages; a deep link has no origin', () => {
    notePathname('/album/b1');
    notePathname('/settings');
    expect(getTrailOrigin()).toBeNull();
  });

  it('survives a reload (sessionStorage) and ignores junk in it', () => {
    notePathname('/radio');
    expect(getTrailOrigin()).toBe('/radio');
    sessionStorage.setItem('ember.trail.origin', '/evil');
    expect(getTrailOrigin()).toBeNull();
  });

  it('tells subscribers only when it changes', () => {
    const fn = vi.fn();
    const off = subscribeTrailOrigin(fn);
    notePathname('/search');
    notePathname('/search');
    notePathname('/album/1');
    expect(fn).toHaveBeenCalledTimes(1);
    off();
    notePathname('/');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('works without storage', () => {
    vi.stubGlobal('sessionStorage', { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); } });
    expect(() => notePathname('/search')).not.toThrow();
    expect(getTrailOrigin()).toBeNull();
  });
});
