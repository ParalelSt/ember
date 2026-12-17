'use client';

import { useCallback, useEffect, useRef, type ReactNode } from 'react';
import { ClockIcon } from '@/components/icons';
import { cn } from '@/lib/utils';
import { TrackRow } from './TrackRow';
import { EmptyState } from '@/components/page/EmptyState';
import { canonicalId } from '@/lib/trackIdentity';
import { songPageHref } from '@/lib/songPage';
import type { PlaybackContext, PlaylistPerson, Track } from '@/types/track';

/** What a page has to hand a track list: who is playing, what is liked, and
 *  the three callbacks. `hooks/useTrackActions` produces exactly this, and
 *  is the only place the "a liked variant counts as liked" rule lives. */
export interface TrackActions {
  currentId: string | null;
  isPlaying: boolean;
  /** Track ids AND normalized song keys of every liked track, so a
   *  different upload of a liked song still shows a filled heart. */
  likedIds: Set<string>;
  onPlay: (track: Track, list?: Track[], context?: PlaybackContext | null) => void;
  onToggle: () => void;
  /** Omit to hide the heart on every row. */
  onLike?: (track: Track) => void;
  /** Whether the server has confirmed a track can no longer be streamed.
   *  A predicate rather than a flag on the row so the rule itself stays in
   *  `lib/playback/queueNav` and this list keeps taking data in. */
  isUnavailable?: (track: Track) => boolean;
  /** Offline, and the song has no copy on the device: its row is dimmed and
   *  a tap explains (see TrackRow's `notDownloaded`). Undefined online. */
  isOutOfReach?: (track: Track) => boolean;
  /** Offline: links to pages that need a connection (the artist's name)
   *  stay put and say why. */
  offline?: boolean;
  /** A downloaded track's local art URL, or null/undefined to fall back to
   *  `track.artworkUrl`. Lets an offline list show local artwork without
   *  this component reaching into the offline store itself. */
  artworkSrcFor?: (track: Track) => string | null;
}

interface Props extends TrackActions {
  tracks: Track[];
  /** Rows before this slice (a paged list), so rank numbers keep counting. */
  indexOffset?: number;
  showAlbum?: boolean;
  /** Show a 1-based rank number in the leading column, hidden on hover so
   *  the play/pause button takes over. Used on the artist "Popular" list. */
  showRank?: boolean;
  onRemove?: (trackId: string) => void;
  /** Where this list lives: drives radio behavior after the queue ends. */
  context?: PlaybackContext | null;
  /** Per-row controls before the heart. Pages pass `renderTrackMenu`; this
   *  list stays presentational and never reaches for the playlist hooks. */
  trailing?: (track: Track) => ReactNode;
  /** Opens the find-replacement dialog for an unavailable track. Omitted on
   *  lists where a replacement wouldn't be actionable (e.g. Recently
   *  played, search results). */
  onReplace?: (track: Track) => void;
  /** Hands every row TrackRow's `trailingPlayControl` shape: the play/pause
   *  button at the trailing end and the current row marked by its title.
   *  Only the search overlay passes it; default off leaves every other list
   *  exactly as it was. */
  trailingPlayControl?: boolean;
  /** Select mode: every row turns into a tick box (TrackRow's `onSelect`).
   *  Omit, or pass `selecting: false`, for the plain list. */
  selection?: { selecting: boolean; isDisabled?: (id: string) => boolean; isSelected: (id: string) => boolean; toggle: (id: string) => void };
  /** "12 Jun" for a row, shown in select mode on a wide list. */
  addedLabel?: (track: Track) => string | undefined;
  /** Who added a song, on a collaborative playlist (TrackRow's `addedBy`). */
  addedBy?: (track: Track) => PlaylistPerson | null | undefined;
}

/** Presentational only: the rows of a collection, album, artist or search
 *  result. Every piece of state arrives as props. */
export function TrackList({
  tracks,
  indexOffset = 0,
  showAlbum = true,
  showRank = true,
  onRemove,
  context,
  trailing,
  onReplace,
  trailingPlayControl = false,
  selection,
  addedLabel,
  addedBy,
  currentId,
  isPlaying,
  likedIds,
  onPlay,
  onToggle,
  onLike,
  isUnavailable,
  isOutOfReach,
  offline = false,
  artworkSrcFor,
}: Props) {
  // Every row gets the same handlers, with its own track handed back as
  // the argument, and only the active row gets `playing`: so a play/pause
  // or a song change re-renders the rows that changed and React.memo
  // (TrackRow) skips the rest. The player rebuilds its toggle and pages
  // rebuild their play callback whenever the song changes, so the handlers
  // read the latest ones through a ref and keep a single identity for the
  // list's whole life (the same trick useTrackActions uses for onLike).
  const latest = useRef({ onPlay, tracks, context, onToggle, selection });
  useEffect(() => {
    latest.current = { onPlay, tracks, context, onToggle, selection };
  });
  const handlePlay = useCallback((track: Track) => {
    const { onPlay: play, tracks: list, context: listContext } = latest.current;
    play(track, list, listContext);
  }, []);
  const handleToggle = useCallback(() => latest.current.onToggle(), []);
  const handleSelect = useCallback((track: Track) => latest.current.selection?.toggle(track.id), []);
  const handleRemove = useCallback((track: Track) => onRemove?.(track.id), [onRemove]);

  if (!tracks?.length) return <EmptyState className="text-sm">No tracks</EmptyState>;

  return (
    // A container query root, not just a viewport one: this list can sit in
    // full-width collection pages OR in the search overlay's ~544px popup on
    // a wide window, and the row's own layout (album/duration columns) needs
    // to key off the space it actually has, not window width. See TrackRow's
    // @3xl grid switch.
    <div className="@container flex flex-col">
      <div className={cn(
        // -mx-row with each row's px-row: the content stays on the page
        // gutter while the hover tint gets room either side of it.
        '-mx-row flex flex-col @3xl:grid @3xl:gap-x-row',
        trailingPlayControl
          ? (showAlbum ? '@3xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_60px_auto]' : '@3xl:grid-cols-[minmax(0,1fr)_60px_auto]')
          : (showAlbum ? '@3xl:grid-cols-[40px_minmax(0,2fr)_minmax(0,1fr)_60px_auto]' : '@3xl:grid-cols-[40px_minmax(0,1fr)_60px_auto]'),
      )}>
        <div data-testid="track-list-heading" className="hidden @3xl:grid @3xl:grid-cols-subgrid col-span-full items-center border-b border-border px-row py-cluster text-xs text-muted-foreground">
          {!trailingPlayControl && <span>{selection?.selecting ? 'Select' : '#'}</span>}
          <span>Title</span>
          {showAlbum && <span>Album</span>}
          <span aria-label="Duration" className="justify-self-center"><ClockIcon className="size-4" /></span>
          <span className="text-right">{selection?.selecting ? 'Added' : ''}</span>
        </div>
      {tracks.map((t, i) => {
        const unavailable = !!isUnavailable?.(t);
        const active = currentId === t.id;
        return (
        <TrackRow
          key={t.id}
          className="px-row @3xl:col-span-full @3xl:grid-cols-subgrid"
          track={t}
          songHref={songPageHref(t)}
          titleOpensSong
          index={indexOffset + i}
          density="list"
          showRank={showRank}
          showAlbum={showAlbum}
          active={active}
          // Only the current row says whether it is playing: the rest are
          // paused as far as their row is concerned, so a play/pause or a
          // song change re-renders at most the old and the new row.
          playing={active ? isPlaying : false}
          // The set carries ids and song keys, so this covers variants too.
          liked={onLike ? likedIds.has(canonicalId(t.id)) : undefined}
          artworkSrc={artworkSrcFor?.(t) ?? undefined}
          onPlay={handlePlay}
          onToggle={handleToggle}
          onLike={onLike}
          onRemove={onRemove ? handleRemove : undefined}
          trailing={trailing?.(t)}
          trailingPlayControl={trailingPlayControl}
          unavailable={unavailable}
          notDownloaded={!unavailable && !!isOutOfReach?.(t)}
          linksOffline={offline}
          onReplace={unavailable && onReplace ? onReplace : undefined}
          onSelect={selection?.selecting ? handleSelect : undefined}
          selectionDisabled={selection?.isDisabled?.(t.id)}
          selected={selection?.selecting ? selection.isSelected(t.id) : false}
          addedLabel={selection?.selecting ? addedLabel?.(t) : undefined}
          addedBy={addedBy?.(t)}
          // Long names scroll on every screen; ones that fit stay still.
          marqueeTitle
        />
        );
      })}
      </div>
    </div>
  );
}
