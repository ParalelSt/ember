'use client';

import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { TrackRow } from '@/components/track/TrackRow';
import type { TrackActions } from '@/components/track/TrackList';
import { Artwork } from '@/components/primitives/Artwork';
import { EmptyState } from '@/components/page/EmptyState';
import { ArtistIcon, ChevronRightIcon } from '@/components/icons';
import { SectionHeader } from '@/components/page/SectionHeader';
import { cn } from '@/lib/utils';
import { canonicalId } from '@/lib/trackIdentity';
import { songPageHref } from '@/lib/songPage';
import type { SearchAlbum, SearchArtist } from '@/lib/search/types';
import { ARTIST_ROW, QUICK_PAD } from './rowStyles';
import { SearchAlbumGrid, SearchAlbumStrip } from './SearchAlbums';
import type { SearchView } from '@/lib/search/view';
import type { PlaybackContext, Track } from '@/types/track';

/** Each row starts fading in this long after the row above it. */
export const STAGGER_MS = 40;
/** Rows further down than this in one arrival all start with the last
 *  one: they are below the fold anyway, and a 30-row answer should not
 *  take a second and a half to finish appearing. */
export const MAX_STAGGER_ROWS = 12;

/** How a row reaches the song's own page.
 *  - `desktop`: the cover and the title both open it; the play button plays.
 *  - `phone`: only the cover opens it; the title still plays, and scrolls
 *    on one line when it does not fit. */
export type SearchResultsPlatform = 'desktop' | 'phone';

export interface SearchResultsProps extends TrackActions {
  view: SearchView;
  platform: SearchResultsPlatform;
  /** Where these results live: drives radio behavior after the queue ends. */
  context?: PlaybackContext | null;
  /** Per-row menu (pages pass `renderTrackMenu`). */
  trailing?: (track: Track) => ReactNode;
  /** TrackRow's search shape: play/pause at the trailing end. */
  trailingPlayControl?: boolean;
  /** How the Albums section looks. `grid` (the search page): square covers,
   *  4 then "Show all". `quick` (the results while typing, in the desktop
   *  dropdown and the phone sheet): one sideways row of up to 4 covers. */
  albumLayout?: 'grid' | 'quick';
}

/** One arriving row. Within one run (one query) the delay is fixed when the
 *  row first appears, so a later arrival (which shifts where the next batch
 *  starts counting) never restarts or rewinds a fade that already ran. A new
 *  run (a new query) recomputes it from the top and restarts the fade in
 *  place: the row keeps its DOM node, only the animation starts over. */
function Arrival({ delayMs, run, children }: { delayMs: number; run: string; children: ReactNode }) {
  const [seen, setSeen] = useState({ run, delay: delayMs });
  if (seen.run !== run) setSeen({ run, delay: delayMs });
  const ref = useRef<HTMLDivElement>(null);
  // A CSS animation only starts again if the element stops animating for a
  // beat: drop the animation name, force the style to be read back (which
  // is what makes the browser forget the one that ran), then let the
  // stylesheet's rule return. The inline delay survives both writes, and
  // nothing here is remounted, so rows two results share keep their DOM.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.animationName = 'none';
    void el.offsetWidth;
    el.style.animationName = '';
  }, [run]);
  return (
    <div ref={ref} data-testid="search-row" className="ember-row-in" style={{ animationDelay: `${seen.delay}ms` }}>
      {children}
    </div>
  );
}

export { ARTIST_ROW };

/** The Artists section: up to three, round pictures, each opening its
 *  artist page. A phone shows them side by side as circles; a desktop
 *  window (`rows`, the owner's desktop pick) lists them as rows, a round
 *  picture with the name and "Artist" and an arrow, above the songs.
 *
 *  A desktop row is built like the song rows under it (TrackRow, list
 *  density): the same grid, gap, padding, radius and hover, so its
 *  background spans the whole row with the arrow inside, the picture lines
 *  up with the song covers and the arrow with the songs' last button.
 *  `playColumn`: the songs have their play button column on the left (the
 *  search page; the overlay's songs play from the right). */
export function SearchArtists({
  artists,
  layout = 'grid',
  playColumn = false,
  quick = false,
}: {
  artists: SearchArtist[];
  layout?: 'grid' | 'rows';
  playColumn?: boolean;
  /** In the quick results: rows share the box's one left edge. */
  quick?: boolean;
}) {
  const rows = layout === 'rows';
  return (
    <section aria-label="Artists" data-testid="search-artists" data-layout={layout} className="py-cluster">
      <h3 className="px-row pb-inset text-xs font-semibold uppercase tracking-wider text-muted-foreground">Artists</h3>
      <div className={rows ? 'flex flex-col' : 'grid grid-cols-3 gap-inset'}>
        {artists.map((a) =>
          rows ? (
            <Link
              key={a.id}
              href={`/artist/${encodeURIComponent(a.id)}`}
              data-testid="search-artist-row"
              className={cn(
                ARTIST_ROW,
                quick && QUICK_PAD,
                playColumn ? 'grid-cols-[minmax(0,1fr)_auto] @3xl:grid-cols-[40px_minmax(0,1fr)_auto]' : 'grid-cols-[minmax(0,1fr)_auto]',
              )}
            >
              {playColumn && <span aria-hidden className="hidden size-8 @3xl:block" />}
              <span className="flex min-w-0 items-center gap-row">
                <Artwork
                  src={a.artworkUrl}
                  alt=""
                  shape="round"
                  loading="lazy"
                  className="grid size-art-xs shrink-0 place-items-center bg-art text-foreground/30"
                >
                  <ArtistIcon className="h-5 w-5" />
                </Artwork>
                <span className="flex min-w-0 flex-col">
                  <span className="truncate text-sm font-semibold">{a.name}</span>
                  <span className="truncate text-xs text-muted-foreground">Artist</span>
                </span>
              </span>
              <span aria-hidden data-testid="search-artist-arrow" className="grid size-8 place-items-center text-muted-foreground">
                <ChevronRightIcon className="h-4 w-4" />
              </span>
            </Link>
          ) : (
            <Link
              key={a.id}
              href={`/artist/${encodeURIComponent(a.id)}`}
              className={cn(
                'flex min-w-0 flex-col gap-inset rounded-md transition-colors hover:bg-card',
                // Left-aligned in the quick results, so the first picture
                // starts on the same line as the covers below it.
                quick ? cn('items-start py-cluster text-left', QUICK_PAD) : 'items-center p-cluster text-center',
              )}
            >
              <Artwork
                src={a.artworkUrl}
                alt=""
                shape="round"
                loading="lazy"
                className="grid size-16 shrink-0 place-items-center bg-art text-foreground/30"
              >
                <ArtistIcon className="h-6 w-6" />
              </Artwork>
              <span className="w-full truncate text-sm font-semibold">{a.name}</span>
              <span className="text-xs text-muted-foreground">Artist</span>
            </Link>
          ),
        )}
      </div>
    </section>
  );
}

const ARTIST_FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
const artistHref = (a: SearchArtist) => `/artist/${encodeURIComponent(a.id)}`;

function ArtistPhoto({ a, className, iconClass }: { a: SearchArtist; className: string; iconClass: string }) {
  return (
    <Artwork src={a.artworkUrl} alt="" shape="round" loading="lazy" className={cn('grid shrink-0 place-items-center bg-art text-foreground/30', className)}>
      <ArtistIcon className={iconClass} />
    </Artwork>
  );
}

/** The search page's Artists: round cards, a 140px picture over the name. */
function ArtistCards({ artists }: { artists: SearchArtist[] }) {
  return (
    <div className="flex flex-wrap gap-block" data-testid="search-artist-cards">
      {artists.map((a) => (
        <Link
          key={a.id}
          href={artistHref(a)}
          data-testid="search-artist-card"
          className={cn('flex w-40 min-w-0 flex-col items-center gap-cluster rounded-xl p-row text-center transition-colors hover:bg-card', ARTIST_FOCUS)}
        >
          <ArtistPhoto a={a} className="size-[140px]" iconClass="h-10 w-10" />
          <span className="w-full truncate text-sm font-semibold">{a.name}</span>
          <span className="text-xs text-muted-foreground">Artist</span>
        </Link>
      ))}
    </div>
  );
}

/** Presentational: the search results as they arrive, from a SearchView
 *  (lib/search/view). Rows only ever join at the end, and each one fades in
 *  a moment after the one above it, counted from the first row of the
 *  arrival it came in with. A new query (a changed `context.query`) counts
 *  every fade from the top again: the rows both results share keep their
 *  DOM nodes, only their animations start over. Memoized, so a parent that
 *  re-renders around it (a search box being typed in) does not re-render a
 *  single row. */
export const SearchResults = memo(function SearchResults({
  view,
  platform,
  context,
  trailing,
  trailingPlayControl = false,
  albumLayout = 'grid',
  currentId,
  isPlaying,
  likedIds,
  onPlay,
  onToggle,
  onLike,
  isUnavailable,
  artworkSrcFor,
}: SearchResultsProps) {
  // Every row gets the same handlers, with its own track handed back as
  // the argument, and only the active row gets `playing`: so a play/pause
  // or a song change re-renders the rows that changed and React.memo
  // (TrackRow) skips the rest. onPlay and onToggle are rebuilt by their
  // hooks whenever the song changes, so the handlers read the latest ones
  // through a ref and keep a single identity (the same trick
  // useTrackActions uses for onLike).
  const latest = useRef({ onPlay, onToggle, view, context });
  useEffect(() => {
    latest.current = { onPlay, onToggle, view, context };
  });
  const handlePlay = useCallback((track: Track) => {
    const { onPlay: play, view: currentView, context: listContext } = latest.current;
    play(track, currentView.tracks, listContext);
  }, []);
  const handleToggle = useCallback(() => latest.current.onToggle(), []);
  // Which run the fades belong to: the query the results answer. A change
  // restarts them all from the top (Arrival above), without remounting.
  const run = context?.type === 'search' ? (context.query ?? '') : '';
  // The row count the last render saw and where the newest arrival began
  // ("adjusting state while rendering": settled before anything mounts).
  // A new run always counts from the top again.
  const count = view.rows.length;
  const [seen, setSeen] = useState({ run, count: 0, batchStart: 0 });
  const batchStart =
    seen.run === run && seen.count === count
      ? seen.batchStart
      : seen.run === run && count > seen.count
        ? seen.count
        : 0;
  if (seen.run !== run || seen.count !== count) setSeen({ run, count, batchStart });

  if (!count) return <EmptyState className="text-sm">No tracks</EmptyState>;

  const desktop = platform === 'desktop';
  // The search page's desktop list (not the overlay): artist cards above the songs.
  const pageLayout = desktop && !trailingPlayControl;
  const delayFor = (i: number) => Math.min(Math.max(0, i - batchStart), MAX_STAGGER_ROWS) * STAGGER_MS;

  const renderTrack = (row: Extract<SearchView['rows'][number], { kind: 'track' }>, i: number, index: number) => {
    const t = row.track;
    const active = currentId === t.id;
    return (
      <Arrival key={row.key} run={run} delayMs={delayFor(i)}>
        <TrackRow
          track={t}
          index={index}
          density="list"
          active={active}
          playing={active ? isPlaying : false}
          liked={onLike ? likedIds.has(canonicalId(t.id)) : undefined}
          artworkSrc={artworkSrcFor?.(t) ?? undefined}
          onPlay={handlePlay}
          onToggle={handleToggle}
          onLike={onLike}
          trailing={trailing?.(t)}
          trailingPlayControl={trailingPlayControl}
          unavailable={!!isUnavailable?.(t)}
          songHref={songPageHref(t)}
          titleOpensSong
          marqueeTitle
        />
      </Arrival>
    );
  };

  const renderAlbums = (albums: SearchAlbum[], heading: 'section' | 'label') =>
    albumLayout === 'quick' ? (
      <SearchAlbumStrip albums={albums} snap={!desktop} />
    ) : (
      <SearchAlbumGrid albums={albums} columns={desktop ? 4 : 2} heading={heading} />
    );

  if (pageLayout) {
    const artists = view.rows.find((r) => r.kind === 'artists')?.artists ?? [];
    const albums = view.rows.find((r) => r.kind === 'albums')?.albums ?? [];
    const songs: ReactNode[] = [];
    let n = 0;
    view.rows.forEach((row, i) => {
      if (row.kind === 'track') songs.push(renderTrack(row, i, n++));
    });
    return (
      <div className="@container flex flex-col">
        {artists.length > 0 && (
          <section aria-label="Artists" data-testid="search-artists" className="py-cluster">
            <SectionHeader title="Artists" className="px-row pb-inset" />
            <ArtistCards artists={artists} />
          </section>
        )}
        {albums.length > 0 && renderAlbums(albums, 'section')}
        {songs.length > 0 && (
          <section aria-label="Songs" data-testid="search-songs" className="py-cluster">
            <SectionHeader title="Songs" className="px-row pb-inset" />
            {songs}
          </section>
        )}
      </div>
    );
  }

  let trackIndex = 0;
  return (
    // A container query root, as in TrackList: the rows key their layout off
    // the space they actually have (the desktop dropdown is ~544px wide).
    <div className="@container flex flex-col">
      {view.rows.map((row, i) => {
        if (row.kind === 'artists') {
          return (
            <Arrival key={row.key} run={run} delayMs={delayFor(i)}>
              <SearchArtists artists={row.artists} layout={desktop ? 'rows' : 'grid'} playColumn={!trailingPlayControl} quick={albumLayout === 'quick'} />
            </Arrival>
          );
        }
        if (row.kind === 'albums') {
          return (
            <Arrival key={row.key} run={run} delayMs={delayFor(i)}>
              {renderAlbums(row.albums, 'label')}
            </Arrival>
          );
        }
        const t = row.track;
        const index = trackIndex++;
        const unavailable = !!isUnavailable?.(t);
        const active = currentId === t.id;
        return (
          <Arrival key={row.key} run={run} delayMs={delayFor(i)}>
            {/* The quick results name their songs like the groups above
                (the search page has its own Songs header). Rows only join
                at the end, so the first song stays first and the label
                stays put. */}
            {albumLayout === 'quick' && index === 0 && (
              <div className="pt-cluster">
                <h3 className="px-row pb-inset text-xs font-semibold uppercase tracking-wider text-muted-foreground">Songs</h3>
              </div>
            )}
            <TrackRow
              track={t}
              index={index}
              density="list"
              active={active}
              playing={active ? isPlaying : false}
              liked={onLike ? likedIds.has(canonicalId(t.id)) : undefined}
              artworkSrc={artworkSrcFor?.(t) ?? undefined}
              onPlay={handlePlay}
              onToggle={handleToggle}
              onLike={onLike}
              trailing={trailing?.(t)}
              trailingPlayControl={trailingPlayControl}
              unavailable={unavailable}
              songHref={songPageHref(t)}
              titleOpensSong
              // Long names scroll on every screen; ones that fit stay still.
              marqueeTitle
              className={albumLayout === 'quick' ? QUICK_PAD : undefined}
            />
          </Arrival>
        );
      })}
    </div>
  );
});
