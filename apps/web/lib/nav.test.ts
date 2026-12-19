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

import { collapseTrail, trailFor, trailOriginFor } from './nav';

const labels = (c: { label: string }[]) => c.map((x) => x.label);

describe('trailOriginFor', () => {
  it('accepts the four tabs and nothing else', () => {
    for (const h of ['/', '/search', '/library', '/radio']) expect(trailOriginFor(h)).toBe(h);
    for (const h of ['/settings', '/album/1', '', null, undefined]) expect(trailOriginFor(h)).toBeNull();
  });
});

describe('trailFor', () => {
  const artist = { id: 'a1', name: 'Radiohead' };
  const album = { id: 'b1', name: 'Kid A' };

  it('has no trail on tabs, Settings, Admin, What\'s new or a missing path', () => {
    for (const p of ['/', '/search', '/library', '/radio', '/settings/profile', '/admin', '/whats-new/x', null]) {
      expect(trailFor(p, 'X')).toEqual([]);
    }
  });

  it('playlist, liked and recent hang under Library whatever the origin', () => {
    for (const p of ['/playlist/p1', '/library/liked', '/library/recent']) {
      expect(trailFor(p, 'Playlist', {}, '/search')).toEqual([
        { label: 'Library', href: '/library' },
        { label: 'Playlist', href: null },
      ]);
    }
  });

  it('mix and chart start at the origin tab, Home on a deep link', () => {
    expect(labels(trailFor('/mix/k', 'Mix'))).toEqual(['Home', 'Mix']);
    expect(labels(trailFor('/chart/s', 'Chart', {}, '/radio'))).toEqual(['Radio', 'Chart']);
  });

  it('album: origin, linked artist, album', () => {
    expect(trailFor('/album/b1', 'Album', { artist }, '/search')).toEqual([
      { label: 'Search', href: '/search' },
      { label: 'Radiohead', href: '/artist/a1' },
      { label: 'Album', href: null },
    ]);
  });

  it('album with no artist known, or an artist without an id', () => {
    expect(labels(trailFor('/album/b1', 'Album'))).toEqual(['Home', 'Album']);
    expect(trailFor('/album/b1', 'Album', { artist: { id: null, name: 'Radiohead' } })[1]).toEqual({
      label: 'Radiohead',
      href: null,
    });
    expect(labels(trailFor('/album/b1', 'Album', { artist: { name: '  ' } }))).toEqual(['Home', 'Album']);
  });

  it('artist from Home or a deep link has no trail crumbs beyond itself', () => {
    expect(trailFor('/artist/a1', 'Artist')).toEqual([{ label: 'Artist', href: null }]);
    expect(trailFor('/artist/a1', 'Artist', {}, '/')).toHaveLength(1);
    expect(labels(trailFor('/artist/a1', 'Artist', {}, '/library'))).toEqual(['Library', 'Artist']);
  });

  it('song: origin, artist, album, song', () => {
    expect(labels(trailFor('/track/t', 'Song', { artist, album }, '/search'))).toEqual([
      'Search',
      'Radiohead',
      'Kid A',
      'Song',
    ]);
    expect(trailFor('/track/t', 'Song', { artist, album })[2].href).toBe('/album/b1');
  });

  it('ignores a bad origin and survives loops (origin is never the page itself)', () => {
    expect(labels(trailFor('/album/b1', 'Album', { artist }, '/album/zzz'))).toEqual(['Home', 'Radiohead', 'Album']);
    expect(labels(trailFor('/album/b1', 'Album', { artist }, '/settings'))).toEqual(['Home', 'Radiohead', 'Album']);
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
  it('leaves three or fewer alone', () => {
    const t = [c('a'), c('b'), c('d')];
    expect(collapseTrail(t)).toBe(t);
  });
  it('folds the middle of a long trail into a hinted ellipsis', () => {
    expect(collapseTrail([c('a'), c('b'), c('d'), c('e')])).toEqual([
      c('a'),
      { label: '…', href: null, hint: 'b › d' },
      c('e'),
    ]);
  });
});
