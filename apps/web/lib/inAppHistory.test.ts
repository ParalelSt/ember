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

import { getTrailOrigin, notePageTitle, startSearchTrip, subscribeTrailOrigin } from './inAppHistory';

const tab = (href: string) => ({ kind: 'tab', href });

describe('the trip (trail origin)', () => {
  it('remembers the last tab opened and keeps it through sub pages', () => {
    expect(getTrailOrigin()).toBeNull();
    notePathname('/search');
    notePathname('/artist/a1');
    notePathname('/album/b1');
    expect(getTrailOrigin()).toEqual(tab('/search'));
  });

  it('opening a tab again replaces it', () => {
    notePathname('/search');
    notePathname('/album/b1');
    notePathname('/library');
    expect(getTrailOrigin()).toEqual(tab('/library'));
  });

  it('ignores Settings and non-tab pages; a deep link has no origin', () => {
    notePathname('/album/b1');
    notePathname('/settings');
    expect(getTrailOrigin()).toBeNull();
  });

  it('a result opened from the dropdown starts a trip at that search, kept across crumb jumps', () => {
    notePathname('/');
    notePathname('/playlist/p1');
    notePageTitle('/playlist/p1', 'Road trip');
    // The dropdown notes the search before the shell notes the page...
    startSearchTrip({ query: ' toxic ', from: 'overlay', scrollTop: 340.4 }, '/album/b1');
    notePathname('/album/b1');
    const trip = { kind: 'search', query: 'toxic', from: 'overlay', scrollTop: 340 };
    expect(getTrailOrigin()).toEqual(trip);
    // ...the artist crumb, then the album again: still the same trip.
    notePathname('/artist/a1');
    notePathname('/album/b1');
    notePathname('/track/t1');
    expect(getTrailOrigin()).toEqual(trip);
  });

  it('the search wins whichever of the two notes comes first', () => {
    notePathname('/playlist/p1');
    notePageTitle('/playlist/p1', 'Road trip');
    notePathname('/album/b1');
    expect(getTrailOrigin()).toEqual({ kind: 'page', href: '/playlist/p1', label: 'Road trip' });
    startSearchTrip({ query: 'toxic', from: 'overlay', scrollTop: 0 }, '/album/b1');
    expect(getTrailOrigin()).toMatchObject({ kind: 'search', query: 'toxic' });
  });

  it('a new search starts a new trip', () => {
    startSearchTrip({ query: 'toxic', from: 'overlay', scrollTop: 10 }, '/album/b1');
    notePathname('/album/b1');
    startSearchTrip({ query: 'aerials', from: 'overlay', scrollTop: 0 }, '/track/t2');
    notePathname('/track/t2');
    expect(getTrailOrigin()).toEqual({ kind: 'search', query: 'aerials', from: 'overlay', scrollTop: 0 });
  });

  it('a sidebar tab ends the search trip', () => {
    startSearchTrip({ query: 'toxic', from: 'overlay', scrollTop: 10 }, '/album/b1');
    notePathname('/album/b1');
    notePathname('/library');
    expect(getTrailOrigin()).toEqual(tab('/library'));
    notePathname('/');
    expect(getTrailOrigin()).toEqual(tab('/'));
  });

  it('a tab reached with the panel still open is a tab trip, whichever note comes first', () => {
    notePathname('/library');
    startSearchTrip({ query: 'toxic', from: 'overlay', scrollTop: 0 }, '/library');
    expect(getTrailOrigin()).toEqual(tab('/library'));
  });

  it('a trip can start on a list page, by its name; steps inside it keep it', () => {
    notePathname('/library');
    notePathname('/playlist/p1');
    notePageTitle('/playlist/p1', 'Road trip');
    // The playlist page itself still hangs under Library; it is only the
    // origin of what is opened from it.
    expect(getTrailOrigin()).toEqual(tab('/library'));
    notePathname('/artist/a1');
    const page = { kind: 'page', href: '/playlist/p1', label: 'Road trip' };
    expect(getTrailOrigin()).toEqual(page);
    notePathname('/album/b1');
    expect(getTrailOrigin()).toEqual(page);
  });

  it('a list page with no name known yet leaves the trip as it was', () => {
    notePathname('/library');
    notePathname('/chart/top');
    notePathname('/album/b1');
    expect(getTrailOrigin()).toEqual(tab('/library'));
    notePageTitle('/album/b1', 'Toxicity');
    notePathname('/artist/a1');
    expect(getTrailOrigin()).toEqual(tab('/library'));
  });

  it('a search left from the full Search page, then a tab right after: the tab wins', () => {
    notePathname('/search');
    startSearchTrip({ query: 'toxic', from: 'page', scrollTop: 90 });
    notePathname('/album/b1');
    expect(getTrailOrigin()).toEqual({ kind: 'search', query: 'toxic', from: 'page', scrollTop: 90 });
    startSearchTrip({ query: 'toxic', from: 'page', scrollTop: 90 });
    notePathname('/radio');
    expect(getTrailOrigin()).toEqual(tab('/radio'));
  });

  it('survives a reload (sessionStorage) and ignores junk in it', () => {
    startSearchTrip({ query: 'toxic', from: 'overlay', scrollTop: 12 });
    const stored = sessionStorage.getItem('ember.trail.trip');
    expect(JSON.parse(stored ?? 'null')).toEqual({ kind: 'search', query: 'toxic', from: 'overlay', scrollTop: 12 });
    // A reload: memory is gone, storage is not.
    resetInAppHistory();
    sessionStorage.setItem('ember.trail.trip', stored as string);
    expect(getTrailOrigin()).toEqual({ kind: 'search', query: 'toxic', from: 'overlay', scrollTop: 12 });
    for (const junk of ['{"kind":"tab","href":"/evil"}', 'not json', '{"kind":"search","query":3}']) {
      resetInAppHistory();
      sessionStorage.setItem('ember.trail.trip', junk);
      expect(getTrailOrigin()).toBeNull();
    }
  });

  it('hands useSyncExternalStore one stable value', () => {
    startSearchTrip({ query: 'toxic', from: 'overlay', scrollTop: 0 });
    expect(getTrailOrigin()).toBe(getTrailOrigin());
  });

  it('tells subscribers only when it changes', () => {
    const fn = vi.fn();
    const off = subscribeTrailOrigin(fn);
    notePathname('/search');
    notePathname('/search');
    notePathname('/album/1');
    expect(fn).toHaveBeenCalledTimes(1);
    startSearchTrip({ query: 'a', from: 'overlay', scrollTop: 0 });
    startSearchTrip({ query: 'a', from: 'overlay', scrollTop: 0 });
    expect(fn).toHaveBeenCalledTimes(2);
    off();
    notePathname('/');
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('works without storage, in memory', () => {
    vi.stubGlobal('sessionStorage', { getItem: () => { throw new Error('x'); }, setItem: () => { throw new Error('x'); }, removeItem: () => {} });
    resetInAppHistory();
    expect(() => notePathname('/search')).not.toThrow();
    expect(getTrailOrigin()).toEqual(tab('/search'));
  });
});
