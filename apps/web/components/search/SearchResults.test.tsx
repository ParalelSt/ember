import fs from 'node:fs';
import path from 'node:path';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MAX_STAGGER_ROWS, SearchResults, STAGGER_MS, type SearchResultsPlatform } from './SearchResults';
import { buildSearchView } from '@/lib/search/view';
import { EMPTY_SEARCH_PARTS, type SearchAlbum, type SearchParts } from '@/lib/search/types';
import type { Track } from '@/types/track';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: ComponentProps<'a'>) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));
vi.mock('sonner', () => ({ toast: { message: vi.fn() } }));

const t = (id: string, title = id, source: Track['source'] = 'youtube'): Track => ({
  id: `${source}:${id}`,
  source,
  sourceId: id,
  title,
  artist: 'Band',
  artistId: 'UCband',
  album: null,
  albumId: null,
  durationSec: 200,
  artworkUrl: `https://example.test/${id}.jpg`,
  streamUrl: '',
});

const parts = (p: Partial<SearchParts>): SearchParts => ({ ...EMPTY_SEARCH_PARTS, ...p });

function renderResults(
  view = buildSearchView('x', parts({ uploads: [], artists: [], songs: [t('a1', 'First'), t('b2', 'Second')], videos: [] })),
  platform: SearchResultsPlatform = 'desktop',
) {
  const onPlay = vi.fn();
  const props = {
    view,
    platform,
    context: { type: 'search' as const, query: 'x' },
    trailingPlayControl: true,
    currentId: null,
    isPlaying: false,
    likedIds: new Set<string>(),
    onPlay,
    onToggle: vi.fn(),
  };
  const utils = render(<SearchResults {...props} />);
  return { ...utils, onPlay, props };
}

const rows = () => screen.getAllByTestId('search-row');
const delays = () => rows().map((r) => r.style.animationDelay);

describe('SearchResults: click targets', () => {
  it('desktop: the cover and the title open the song page, the play button plays the list', () => {
    const { onPlay, props } = renderResults();
    const first = rows()[0];
    expect(within(first).getByTestId('track-row-cover-link')).toHaveAttribute('href', '/track/a1');
    const title = within(first).getByTestId('track-row-title-link');
    expect(title).toHaveAttribute('href', '/track/a1');
    fireEvent.click(title);
    expect(onPlay).not.toHaveBeenCalled();
    fireEvent.click(within(first).getByTestId('track-row-play'));
    expect(onPlay).toHaveBeenCalledWith(props.view.tracks[0], props.view.tracks, { type: 'search', query: 'x' });
  });

  it('desktop: a title too long for its column scrolls inside the song link', () => {
    renderResults();
    const link = within(rows()[0]).getByTestId('track-row-title-link');
    expect(link.querySelector('[data-testid="marquee"]')).not.toBeNull();
  });

  it('phone: the title opens the song page and does not play', () => {
    const { onPlay } = renderResults(undefined, 'phone');
    const first = rows()[0];
    expect(within(first).getByTestId('track-row-cover-link')).toHaveAttribute('href', '/track/a1');
    const title = within(first).getByTestId('track-row-title-link');
    expect(title).toHaveAttribute('href', '/track/a1');
    fireEvent.click(title);
    expect(onPlay).not.toHaveBeenCalled();
  });

  it('phone rows keep their buttons (play, menu slot) beside the scrolling title', () => {
    renderResults(undefined, 'phone');
    expect(within(rows()[0]).getByTestId('track-row-play')).toBeInTheDocument();
  });

  it('an upload has no song page: no links, the cover plays', () => {
    const view = buildSearchView('x', parts({ uploads: [t('u1', 'Mine', 'upload')], artists: [], songs: [], videos: [] }));
    const { onPlay } = renderResults(view);
    expect(screen.queryByTestId('track-row-cover-link')).toBeNull();
    expect(screen.queryByTestId('track-row-title-link')).toBeNull();
    fireEvent.click(rows()[0].querySelector('img')!.parentElement!);
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it('says No tracks when there is nothing', () => {
    renderResults(buildSearchView('x', parts({ uploads: [], artists: [], songs: [], videos: [] })));
    expect(screen.getByText('No tracks')).toBeInTheDocument();
  });
});

describe('SearchResults: the Artists section', () => {
  const artists = [
    { id: 'UCdemetori', name: 'Demetori', artworkUrl: 'https://example.test/d.jpg' },
    { id: 'UCother', name: 'Demetori Tribute', artworkUrl: null },
  ];

  it('shows each artist round, with its name and "Artist", opening its page', () => {
    renderResults(buildSearchView('demetori', parts({ uploads: [], artists, songs: [t('a1')], videos: [] })));
    const section = screen.getByTestId('search-artists');
    expect(within(section).getByText('Artists')).toBeInTheDocument();
    const links = within(section).getAllByRole('link');
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['/artist/UCdemetori', '/artist/UCother']);
    expect(within(links[0]).getByText('Demetori')).toBeInTheDocument();
    expect(within(links[0]).getByText('Artist')).toBeInTheDocument();
    expect(links[0].querySelector('.rounded-full')).not.toBeNull();
  });

  it('desktop: the artists are list rows, round picture, name, "Artist" and an arrow', () => {
    renderResults(buildSearchView('demetori', parts({ uploads: [], artists, songs: [t('a1')], videos: [] })), 'desktop');
    const section = screen.getByTestId('search-artists');
    expect(section).toHaveAttribute('data-layout', 'rows');
    expect(section.querySelector('.grid-cols-3')).toBeNull();
    const links = within(section).getAllByRole('link');
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link.className).toContain('items-center');
      expect(link.className).not.toContain('flex-col');
      expect(link.querySelector('.rounded-full')).not.toBeNull();
      expect(link.querySelector('.phosphor-caret-right')).not.toBeNull();
      expect(within(link).getByText('Artist')).toBeInTheDocument();
    }
    expect(within(links[1]).getByText('Demetori Tribute')).toBeInTheDocument();
  });

  it('desktop: an artist row is boxed like the song rows, the arrow inside it at the right (owner report)', () => {
    renderResults(buildSearchView('demetori', parts({ uploads: [], artists, songs: [t('a1')], videos: [] })), 'desktop');
    const link = screen.getAllByTestId('search-artist-row')[0];
    const song = screen.getByTestId('track-row');
    // The same box: grid, gap, padding, radius and hover as a song row.
    for (const c of ['grid', 'items-center', 'rounded-md', 'hover:bg-card', 'transition-colors']) {
      expect(link, c).toHaveClass(c);
      expect(song, c).toHaveClass(c);
    }
    // Same 12px gap and 8px padding: the song row still spells them raw
    // (gap-3 py-2, under its lint baseline), the artist row uses the tokens.
    expect(link).toHaveClass('gap-row', 'py-cluster');
    expect(song).toHaveClass('gap-3', 'py-2');
    expect(link).toHaveClass('w-full', 'min-w-0');
    // Two columns, like the overlay's song rows (they play from the right):
    // the picture and name, then the arrow in a button-sized cell.
    expect(link.className).toContain('grid-cols-[minmax(0,1fr)_auto]');
    expect(link.className).not.toContain('40px');
    const arrow = within(link).getByTestId('search-artist-arrow');
    expect(arrow).toHaveClass('size-8', 'place-items-center');
    expect(arrow.querySelector('.phosphor-caret-right')).not.toBeNull();
    expect(link.lastElementChild).toBe(arrow);
    expect(within(link).getByText('Demetori')).toHaveClass('truncate', 'font-semibold');
  });

  it('phone: the artists stay side by side as circles, with no arrow', () => {
    renderResults(buildSearchView('demetori', parts({ uploads: [], artists, songs: [t('a1')], videos: [] })), 'phone');
    const section = screen.getByTestId('search-artists');
    expect(section).toHaveAttribute('data-layout', 'grid');
    expect(section.querySelector('.grid-cols-3')).not.toBeNull();
    const links = within(section).getAllByRole('link');
    expect(links[0].className).toContain('flex-col');
    expect(section.querySelector('.phosphor-caret-right')).toBeNull();
  });

  it('a direct artist search puts it first', () => {
    renderResults(buildSearchView('demetori', parts({ uploads: [], artists, songs: [t('a1'), t('b2')], videos: [] })));
    expect(rows()[0]).toContainElement(screen.getByTestId('search-artists'));
  });

  it('any search puts it first, above the songs', () => {
    const songs = [t('a1'), t('b2'), t('c3'), t('d4')];
    renderResults(buildSearchView('something else', parts({ uploads: [], artists, songs, videos: [] })));
    expect(rows()[0]).toContainElement(screen.getByTestId('search-artists'));
  });
});

describe('SearchResults: rows fade in one after another', () => {
  it('each row starts a moment after the row above', () => {
    renderResults(buildSearchView('x', parts({ uploads: [], artists: [], songs: [t('a1'), t('b2'), t('c3')], videos: [] })));
    expect(rows().every((r) => r.classList.contains('ember-row-in'))).toBe(true);
    expect(delays()).toEqual(['0ms', `${STAGGER_MS}ms`, `${2 * STAGGER_MS}ms`]);
  });

  it('a later group staggers from its own first row, and rows already shown keep their timing', () => {
    // Songs that match the query, so they show before the videos arrive.
    const p1 = parts({ uploads: [], artists: [], songs: [t('a1', 'x one'), t('b2', 'x two')] });
    const { rerender, props } = renderResults(buildSearchView('x', p1));
    const before = delays();
    expect(before).toHaveLength(2);
    const p2 = { ...p1, videos: [t('v1'), t('v2')] };
    rerender(<SearchResults {...props} view={buildSearchView('x', p2)} />);
    expect(delays()).toEqual([...before, '0ms', `${STAGGER_MS}ms`]);
  });

  it('a long arrival stops adding delay after a dozen rows', () => {
    const songs = Array.from({ length: 20 }, (_, i) => t(`s${i}`));
    renderResults(buildSearchView('x', parts({ uploads: [], artists: [], songs, videos: [] })));
    expect(delays().at(-1)).toBe(`${MAX_STAGGER_ROWS * STAGGER_MS}ms`);
  });

  // A new query used to remount the whole list (key={query}) to restart the
  // fades; now the fades restart in place and the rows both queries share
  // keep their DOM.
  describe('a new query restarts the fades without remounting the rows', () => {
    function renderWith(view: ComponentProps<typeof SearchResults>) {
      return render(<SearchResults {...view} />);
    }

    const props = (
      view: ComponentProps<typeof SearchResults>['view'],
      query: string,
      over: Partial<ComponentProps<typeof SearchResults>> = {},
    ): ComponentProps<typeof SearchResults> => ({
      platform: 'desktop',
      trailingPlayControl: true,
      currentId: null,
      isPlaying: false,
      likedIds: new Set<string>(),
      onPlay: vi.fn(),
      onToggle: vi.fn(),
      context: { type: 'search', query },
      view,
      ...over,
    });

    it('a new query restarts the fades from the top, and the rows it shares keep their DOM nodes', () => {
      const p1 = parts({ uploads: [], artists: [], songs: [t('a1', 'First'), t('b2', 'Second'), t('c3', 'Third')], videos: [] });
      const { rerender } = renderWith(props(buildSearchView('x', p1), 'x'));
      const before = rows();
      expect(delays()).toEqual(['0ms', `${STAGGER_MS}ms`, `${2 * STAGGER_MS}ms`]);

      const p2 = parts({ uploads: [], artists: [], songs: [t('b2', 'Second'), t('a1', 'First')], videos: [] });
      rerender(<SearchResults {...props(buildSearchView('y', p2), 'y')} />);

      const after = rows();
      expect(after).toHaveLength(2);
      // Same elements, reordered: b2 led before at 40ms and leads again, a1
      // was first and is second now. c3, dropped by the new query, is gone.
      expect(after[0]).toBe(before[1]);
      expect(after[1]).toBe(before[0]);
      // The fades recount from the top for the new query: neither row keeps
      // the delay it froze in the old one.
      expect(delays()).toEqual(['0ms', `${STAGGER_MS}ms`]);
      expect(after.every((r) => r.classList.contains('ember-row-in'))).toBe(true);
    });

    it('a kept row fade restarts on its own DOM node: the animation is dropped and given back in place', () => {
      // Every fade restart goes through one style write: drop the
      // animation name for a beat, then let the stylesheet's rule back in.
      const writes: string[] = [];
      const styleProto = Object.getPrototypeOf(document.createElement('div').style) as CSSStyleDeclaration;
      const setProperty = styleProto.setProperty;
      styleProto.setProperty = function (this: CSSStyleDeclaration, name: string, value: string, priority?: string) {
        if (name === 'animation-name') writes.push(value);
        return setProperty.call(this, name, value, priority);
      };
      try {
        const p1 = parts({ uploads: [], artists: [], songs: [t('a1', 'First'), t('b2', 'Second')], videos: [] });
        const { rerender } = renderWith(props(buildSearchView('x', p1), 'x'));
        const before = rows();
        // Mount: one drop/give-back per row.
        expect(writes).toEqual(['none', '', 'none', '']);

        const p2 = parts({ uploads: [], artists: [], songs: [t('a1', 'First')], videos: [] });
        rerender(<SearchResults {...props(buildSearchView('y', p2), 'y')} />);

        // The kept row restarts its animation in place; nothing remounted.
        expect(rows()[0]).toBe(before[0]);
        expect(writes.slice(4)).toEqual(['none', '']);
      } finally {
        styleProto.setProperty = setProperty;
      }
    });
  });

  describe('the stylesheet', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../app/globals.css'), 'utf8');

    it('fades opacity only, so a row has its full height from the first frame (no layout jump)', () => {
      const frames = css.match(/@keyframes ember-row-in\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
      expect(frames).toMatch(/opacity/);
      expect(frames).not.toMatch(/height|margin|padding|max-height|transform|top/);
      // `both`: invisible during its delay, then stays visible.
      expect(css).toMatch(/\.ember-row-in\s*\{[^}]*\bboth\b/);
    });

    it('with reduced motion the rows simply appear', () => {
      const reduced = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/g)].map((m) => m[1]);
      expect(reduced.some((block) => /\.ember-row-in\s*\{\s*animation:\s*none/.test(block))).toBe(true);
    });
  });
});

describe('SearchResults: the search page (desktop)', () => {
  const artists = [
    { id: 'UC1', name: 'Alpha', artworkUrl: null },
    { id: 'UC2', name: 'Beta', artworkUrl: null },
    { id: 'UC3', name: 'Gamma', artworkUrl: null },
  ] as SearchParts['artists'];

  it('artists are links to their pages, then a Songs heading, with no arrows', () => {
    render(
      <SearchResults
        view={buildSearchView('x', parts({ uploads: [], artists, songs: [t('s1'), t('s2')], videos: [] }))}
        platform="desktop"
        currentId={null}
        isPlaying={false}
        likedIds={new Set()}
        onPlay={vi.fn()}
        onToggle={vi.fn()}
      />,
    );
    for (const n of ['Alpha', 'Beta', 'Gamma']) {
      const link = screen.getByRole('link', { name: new RegExp(n) });
      expect(link.getAttribute('href')).toMatch(/^\/artist\/UC/);
    }
    expect(screen.getByRole('heading', { name: 'Songs' })).toBeTruthy();
    expect(screen.queryByTestId('search-artist-arrow')).toBeNull();
  });
});

describe('SearchResults: albums', () => {
  const album = (n: number, over: Partial<SearchAlbum> = {}): SearchAlbum => ({
    id: `MPREb_${n}`,
    title: `Album ${n}`,
    artist: 'Band',
    artistId: 'UCband',
    year: 2020 + n,
    artworkUrl: null,
    ...over,
  });
  const albums = (n: number) => Array.from({ length: n }, (_, i) => album(i + 1));
  const withAlbums = (list: SearchAlbum[]) =>
    buildSearchView('x', parts({
      uploads: [],
      artists: [{ id: 'UC1', name: 'Band', artworkUrl: null }],
      albums: list,
      songs: [t('a1', 'First')],
      videos: [],
    }));
  const renderPage = (list: SearchAlbum[], platform: SearchResultsPlatform) =>
    render(
      <SearchResults
        view={withAlbums(list)}
        platform={platform}
        context={{ type: 'search', query: 'x' }}
        currentId={null}
        isPlaying={false}
        likedIds={new Set()}
        onPlay={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

  it('search page, desktop: Albums sits between Artists and Songs, 4 across, 4 then Show all', () => {
    renderPage(albums(6), 'desktop');
    const sections = screen.getAllByRole('region').map((s) => s.getAttribute('aria-label'));
    expect(sections).toEqual(['Artists', 'Albums', 'Songs']);
    const section = screen.getByTestId('search-albums');
    expect(section).toHaveAttribute('data-layout', 'grid');
    expect(section.querySelector('.grid-cols-4')).not.toBeNull();
    expect(screen.getAllByTestId('search-album-card')).toHaveLength(4);
    const toggle = screen.getByRole('button', { name: 'Show all' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(screen.getAllByTestId('search-album-card')).toHaveLength(6);
    fireEvent.click(screen.getByRole('button', { name: 'Show less' }));
    expect(screen.getAllByTestId('search-album-card')).toHaveLength(4);
  });

  it('a card shows the title and "Artist · Year" and opens the album page', () => {
    renderPage([album(1, { id: 'MPREb_a/b' }), album(2, { year: null })], 'desktop');
    const [first, second] = screen.getAllByTestId('search-album-card');
    expect(first).toHaveAttribute('href', '/album/MPREb_a%2Fb');
    expect(first).toHaveTextContent('Album 1');
    expect(first).toHaveTextContent('Band · 2021');
    expect(second).toHaveTextContent(/^Album 2Band$/);
  });

  it('no Show all when there are 4 albums or fewer', () => {
    renderPage(albums(4), 'desktop');
    expect(screen.getAllByTestId('search-album-card')).toHaveLength(4);
    expect(screen.queryByTestId('search-albums-toggle')).toBeNull();
  });

  it('search page, phone: 2 columns, right under the artists and above the songs', () => {
    renderPage(albums(5), 'phone');
    const section = screen.getByTestId('search-albums');
    expect(section.querySelector('.grid-cols-2')).not.toBeNull();
    expect(screen.getAllByTestId('search-album-card')).toHaveLength(4);
    const order = rows().map((r) =>
      r.querySelector('[data-testid="search-artists"]') ? 'artists' : r.querySelector('[data-testid="search-albums"]') ? 'albums' : 'song',
    );
    expect(order).toEqual(['artists', 'albums', 'song']);
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(screen.getAllByTestId('search-album-card')).toHaveLength(5);
  });

  it.each(['desktop', 'phone'] as const)('albums default to the grid (%s), whatever the row shape', (platform) => {
    renderResults(withAlbums(albums(5)), platform);
    expect(screen.getByTestId('search-albums')).toHaveAttribute('data-layout', 'grid');
  });

  it('the search page\'s rows and artists keep their own edges', () => {
    renderResults(buildSearchView('x', parts({ uploads: [], artists: [{ id: 'UCa', name: 'A', artworkUrl: null }], songs: [t('a1')], videos: [] })));
    expect(screen.getByTestId('track-row')).not.toHaveClass('px-row');
    expect(within(screen.getByTestId('search-artists')).getByRole('link')).not.toHaveClass('px-row');
  });

  const renderQuick = (list: SearchAlbum[], platform: SearchResultsPlatform) =>
    render(
      <SearchResults
        view={withAlbums(list)}
        platform={platform}
        context={{ type: 'search', query: 'x' }}
        trailingPlayControl
        albumLayout="quick"
        currentId={null}
        isPlaying={false}
        likedIds={new Set()}
        onPlay={vi.fn()}
        onToggle={vi.fn()}
      />,
    );

  it.each(['desktop', 'phone'] as const)('albumLayout="quick" (%s): one row of 4 covers at most, no grid and no Show all', (platform) => {
    renderQuick(albums(6), platform);
    expect(screen.getByTestId('search-albums')).toHaveAttribute('data-layout', 'strip');
    const strip = screen.getByTestId('search-album-strip');
    expect(strip).toHaveClass('flex', 'overflow-x-auto', 'scrollbar-none');
    expect(strip).not.toHaveClass('flex-wrap', 'flex-col');
    expect(strip.classList.contains('snap-x')).toBe(platform === 'phone');
    const tiles = screen.getAllByTestId('search-album-tile');
    expect(tiles).toHaveLength(4);
    expect(tiles.map((t) => t.getAttribute('href'))).toEqual([1, 2, 3, 4].map((n) => `/album/MPREb_${n}`));
    expect(screen.queryByTestId('search-album-card')).toBeNull();
    expect(screen.queryByText('Show all')).toBeNull();
  });

  it('a quick tile shows the title and "Artist · Year", dropping a missing year', () => {
    renderQuick([album(1, { id: 'MPREb_a/b' }), album(2, { year: null })], 'desktop');
    const [first, second] = screen.getAllByTestId('search-album-tile');
    expect(first).toHaveAttribute('href', '/album/MPREb_a%2Fb');
    expect(first).toHaveTextContent(`Album 1Band · ${album(1).year}`);
    expect(second).toHaveTextContent(/^Album 2Band$/);
  });

  it('quick layout: one Songs label, above the first song row only, styled like the other group labels', () => {
    renderQuick(albums(2), 'desktop');
    const label = screen.getByRole('heading', { name: 'Songs' });
    expect(label.className).toBe(screen.getByRole('heading', { name: 'Albums' }).className);
    const songRows = rows().filter((r) => within(r).queryByTestId('track-row-play'));
    expect(songRows[0]).toContainElement(label);
    expect(screen.getAllByRole('heading', { name: 'Songs' })).toHaveLength(1);
  });

  it('quick layout: no Songs label without songs', () => {
    const view = buildSearchView('x', parts({ uploads: [], artists: [], albums: albums(2), songs: [], videos: [] }));
    render(
      <SearchResults view={view} platform="desktop" albumLayout="quick" currentId={null} isPlaying={false} likedIds={new Set()} onPlay={vi.fn()} onToggle={vi.fn()} />,
    );
    expect(screen.queryByRole('heading', { name: 'Songs' })).toBeNull();
  });

  it('page layout: only the section header says Songs', () => {
    renderPage(albums(2), 'desktop');
    expect(screen.getAllByRole('heading', { name: 'Songs' })).toHaveLength(1);
    expect(screen.getByTestId('search-songs')).toContainElement(screen.getByRole('heading', { name: 'Songs' }));
    expect(rows().some((r) => within(r).queryByRole('heading', { name: 'Songs' }))).toBe(false);
  });
});
