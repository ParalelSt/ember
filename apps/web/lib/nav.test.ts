import { describe, expect, it } from 'vitest';
import { ADMIN_NAV_ITEM, BASE_NAV, backRouteFor, isNavActive } from './nav';

describe('isNavActive', () => {
  it('exact-matches Home', () => {
    expect(isNavActive('/', '/')).toBe(true);
    expect(isNavActive('/', '/search')).toBe(false);
  });

  it('exact-matches Library, not a sub-route', () => {
    expect(isNavActive('/library', '/library')).toBe(true);
    expect(isNavActive('/library', '/library/liked')).toBe(false);
  });

  it('prefix-matches everything else, e.g. Settings sub-routes', () => {
    expect(isNavActive('/settings', '/settings/profile')).toBe(true);
    expect(isNavActive('/settings', '/settings')).toBe(true);
  });
});

describe('BASE_NAV', () => {
  it('lists Home, Search, Library, Radio, Settings in order with their hrefs', () => {
    expect(BASE_NAV.map((item) => [item.href, item.label])).toEqual([
      ['/', 'Home'],
      ['/search', 'Search'],
      ['/library', 'Library'],
      ['/radio', 'Radio'],
      ['/settings', 'Settings'],
    ]);
  });
});

describe('ADMIN_NAV_ITEM', () => {
  it('is the Admin link', () => {
    expect(ADMIN_NAV_ITEM).toEqual({ href: '/admin', label: 'Admin', icon: 'admin' });
  });
});

describe('backRouteFor', () => {
  it('top level tabs get no back button', () => {
    for (const p of ['/', '/search', '/library', '/radio', '/settings', '/whats-new', '/admin', '/admin/users', '/tabs/t1', '/transfer', null]) {
      expect(backRouteFor(p)).toBeNull();
    }
  });

  it('collection and detail pages get one, on both sizes', () => {
    expect(backRouteFor('/playlist/abc')).toEqual({ fallbackHref: '/library', phone: true });
    expect(backRouteFor('/library/liked')).toEqual({ fallbackHref: '/library', phone: true });
    expect(backRouteFor('/library/recent')).toEqual({ fallbackHref: '/library', phone: true });
    for (const p of ['/album/a1', '/artist/x', '/track/t1', '/chart/top-50', '/mix/rock']) {
      expect(backRouteFor(p)).toEqual({ fallbackHref: '/', phone: true });
    }
  });

  it('Settings sections and a What\'s new entry keep their own phone back, so only the top bar gets it', () => {
    expect(backRouteFor('/settings/uploads')).toEqual({ fallbackHref: '/settings', phone: false });
    expect(backRouteFor('/settings/appearance')).toEqual({ fallbackHref: '/settings', phone: false });
    expect(backRouteFor('/whats-new/0.7.12')).toEqual({ fallbackHref: '/whats-new', phone: false });
  });

  it('does not match look-alike paths', () => {
    expect(backRouteFor('/library/likedx')).toBeNull();
    expect(backRouteFor('/playlists')).toBeNull();
    expect(backRouteFor('/album')).toBeNull();
  });
});

import {
  collapseTrail,
  isListPage,
  isTrailOrigin,
  isTripStep,
  searchCrumbLabel,
  searchPageHref,
  trailFor,
  trailOriginFor,
  type SearchTrailOrigin,
} from './nav';

const labels = (c: { label: string }[]) => c.map((x) => x.label);
const search = (query: string, from: 'overlay' | 'page' = 'overlay', scrollTop = 0): SearchTrailOrigin => ({
  kind: 'search',
  query,
  from,
  scrollTop,
});

describe('trailOriginFor', () => {
  it('accepts the four tabs and nothing else', () => {
    for (const h of ['/', '/search', '/library', '/radio']) expect(trailOriginFor(h)).toBe(h);
    for (const h of ['/settings', '/album/1', '', null, undefined]) expect(trailOriginFor(h)).toBeNull();
  });
});

describe('search crumb text', () => {
  it('quotes the query, or says plain Search for an empty box', () => {
    expect(searchCrumbLabel('toxic')).toBe('Search "toxic"');
    expect(searchCrumbLabel('  toxic  ')).toBe('Search "toxic"');
    expect(searchCrumbLabel('   ')).toBe('Search');
  });
  it('cuts a long query, keeping the closing quote', () => {
    const label = searchCrumbLabel('system of a down greatest hits live');
    expect(label).toBe('Search "system of a down…"');
    expect(label.endsWith('…"')).toBe(true);
    expect(label.length).toBeLessThanOrEqual('Search ""'.length + 18);
  });
  it('the Search page href, encoded and trimmed', () => {
    expect(searchPageHref(' a&b ')).toBe('/search?q=a%26b');
    expect(searchPageHref('')).toBe('/search?q=');
  });
});

describe('isTrailOrigin', () => {
  it('accepts well formed origins', () => {
    expect(isTrailOrigin({ kind: 'tab', href: '/library' })).toBe(true);
    expect(isTrailOrigin(search('toxic', 'page', 120))).toBe(true);
    expect(isTrailOrigin({ kind: 'page', href: '/playlist/p1', label: 'Mine' })).toBe(true);
  });
  it('rejects junk', () => {
    for (const v of [
      null,
      'x',
      { kind: 'tab', href: '/settings' },
      { kind: 'search', query: 1, from: 'overlay', scrollTop: 0 },
      { kind: 'search', query: 'a', from: 'elsewhere', scrollTop: 0 },
      { kind: 'search', query: 'a', from: 'page', scrollTop: Number.NaN },
      { kind: 'page', href: '/album/1', label: 'x' },
      { kind: 'page', href: '/playlist/1', label: '  ' },
      { kind: 'what' },
    ]) {
      expect(isTrailOrigin(v)).toBe(false);
    }
  });
  it('knows list pages from trip steps', () => {
    for (const p of ['/playlist/1', '/library/liked', '/library/recent', '/chart/x', '/mix/y']) {
      expect(isListPage(p)).toBe(true);
      expect(isTripStep(p)).toBe(false);
    }
    for (const p of ['/album/1', '/artist/1', '/track/1']) {
      expect(isTripStep(p)).toBe(true);
      expect(isListPage(p)).toBe(false);
    }
    expect(isListPage('/library')).toBe(false);
    expect(isTripStep(null)).toBe(false);
  });
});

describe('trailFor', () => {
  const artist = { id: 'a1', name: 'System Of A Down' };
  const album = { id: 'b1', name: 'Toxicity' };

  it('has no trail on tabs, Settings, Admin, What\'s new or a missing path', () => {
    for (const p of ['/', '/search', '/library', '/radio', '/settings/profile', '/admin', '/whats-new/x', null]) {
      expect(trailFor(p, 'X')).toEqual([]);
    }
  });

  it('always starts at Home', () => {
    for (const origin of [null, '/', '/library', search('toxic'), { kind: 'page' as const, href: '/chart/c', label: 'Top 50' }]) {
      for (const p of ['/playlist/p1', '/chart/s', '/album/b1', '/artist/a1', '/track/t']) {
        expect(trailFor(p, 'X', { artist, album }, origin)[0]).toEqual({ label: 'Home', href: '/' });
      }
    }
  });

  it('playlist, liked and recent hang under Library whatever the origin', () => {
    for (const p of ['/playlist/p1', '/library/liked', '/library/recent']) {
      for (const origin of ['/search', search('toxic')]) {
        expect(trailFor(p, 'Mine', {}, origin)).toEqual([
          { label: 'Home', href: '/' },
          { label: 'Library', href: '/library' },
          { label: 'Mine', href: null },
        ]);
      }
    }
  });

  it('mix and chart: Home, then where the trip began', () => {
    expect(labels(trailFor('/mix/k', 'Mix'))).toEqual(['Home', 'Mix']);
    expect(labels(trailFor('/chart/s', 'Top 50', {}, '/radio'))).toEqual(['Home', 'Radio', 'Top 50']);
  });

  it('the owner\'s trip: a search for "toxic" stays the second crumb on the album and the artist', () => {
    const origin = search('toxic', 'overlay', 340);
    const onAlbum = trailFor('/album/b1', 'Toxicity', { artist }, origin);
    expect(labels(onAlbum)).toEqual(['Home', 'Search "toxic"', 'System Of A Down', 'Toxicity']);
    expect(onAlbum[1]).toEqual({ label: 'Search "toxic"', href: '/search?q=toxic', hint: 'Search "toxic"', search: origin });
    expect(onAlbum[2].href).toBe('/artist/a1');
    // The artist crumb leads to the artist page: same trip, same origin.
    expect(labels(trailFor('/artist/a1', 'System Of A Down', {}, origin))).toEqual([
      'Home',
      'Search "toxic"',
      'System Of A Down',
    ]);
  });

  it('a search from the Search page links that page', () => {
    const c = trailFor('/artist/a1', 'X', {}, search('b&w', 'page', 50))[1];
    expect(c.href).toBe('/search?q=b%26w');
    expect(c.search?.from).toBe('page');
  });

  it('a long query is cut on the crumb and whole in its hint', () => {
    const q = 'a much longer query than fits here';
    const c = trailFor('/artist/a1', 'X', {}, search(q))[1];
    expect(c.label.endsWith('…"')).toBe(true);
    expect(c.hint).toBe(`Search "${q}"`);
  });

  it('a trip that began on a tab or a list page starts Home › that origin', () => {
    expect(labels(trailFor('/artist/a1', 'X', {}, '/library'))).toEqual(['Home', 'Library', 'X']);
    expect(labels(trailFor('/album/b1', 'Toxicity', { artist }, { kind: 'tab', href: '/radio' }))).toEqual([
      'Home',
      'Radio',
      'System Of A Down',
      'Toxicity',
    ]);
    const page = { kind: 'page' as const, href: '/playlist/p1', label: 'Road trip' };
    expect(trailFor('/album/b1', 'Toxicity', { artist }, page).slice(0, 2)).toEqual([
      { label: 'Home', href: '/' },
      { label: 'Road trip', href: '/playlist/p1' },
    ]);
  });

  it('from Home or a deep link: Home, then the page', () => {
    expect(trailFor('/artist/a1', 'X')).toEqual([
      { label: 'Home', href: '/' },
      { label: 'X', href: null },
    ]);
    expect(labels(trailFor('/artist/a1', 'X', {}, '/'))).toEqual(['Home', 'X']);
    expect(labels(trailFor('/album/b1', 'Toxicity', { artist }, { kind: 'tab', href: '/' }))).toEqual([
      'Home',
      'System Of A Down',
      'Toxicity',
    ]);
  });

  it('album with no artist known, or an artist without an id', () => {
    expect(labels(trailFor('/album/b1', 'Album'))).toEqual(['Home', 'Album']);
    expect(trailFor('/album/b1', 'Album', { artist: { id: null, name: 'SOAD' } })[1]).toEqual({ label: 'SOAD', href: null });
    expect(labels(trailFor('/album/b1', 'Album', { artist: { name: '  ' } }))).toEqual(['Home', 'Album']);
  });

  it('song: Home, origin, artist, album, song', () => {
    expect(labels(trailFor('/track/t', 'Aerials', { artist, album }, search('toxic')))).toEqual([
      'Home',
      'Search "toxic"',
      'System Of A Down',
      'Toxicity',
      'Aerials',
    ]);
    expect(trailFor('/track/t', 'Aerials', { artist, album })[2].href).toBe('/album/b1');
  });

  it('ignores a bad origin, and a list page origin is never the page itself', () => {
    expect(labels(trailFor('/album/b1', 'T', { artist }, '/album/zzz'))).toEqual(['Home', 'System Of A Down', 'T']);
    expect(labels(trailFor('/album/b1', 'T', { artist }, '/settings'))).toEqual(['Home', 'System Of A Down', 'T']);
    const self = { kind: 'page' as const, href: '/chart/s', label: 'Top 50' };
    expect(labels(trailFor('/chart/s', 'Top 50', {}, self))).toEqual(['Home', 'Top 50']);
  });

  it('keeps very long names whole (the component truncates)', () => {
    const name = 'x'.repeat(200);
    expect(trailFor('/album/b1', 'Album', { artist: { id: 'a', name } })[1].label).toBe(name);
  });

  it('agrees with the back buttons: every trail page has one', () => {
    for (const p of ['/playlist/p1', '/library/liked', '/album/1', '/artist/1', '/track/1', '/chart/1', '/mix/1']) {
      expect(backRouteFor(p)).not.toBeNull();
      expect(trailFor(p, 'X').length).toBeGreaterThan(0);
    }
  });
});

describe('collapseTrail', () => {
  const c = (l: string) => ({ label: l, href: '/' + l });
  it('leaves five or fewer alone (the owner\'s whole trip fits)', () => {
    const t = [c('a'), c('b'), c('d'), c('e'), c('f')];
    expect(collapseTrail(t)).toBe(t);
  });
  it('keeps Home, the origin and the last two, folding the rest into a hinted ellipsis', () => {
    expect(collapseTrail([c('a'), c('b'), c('d'), c('e'), c('f'), c('g')])).toEqual([
      c('a'),
      c('b'),
      { label: '…', href: null, hint: 'd › e' },
      c('f'),
      c('g'),
    ]);
  });
});
