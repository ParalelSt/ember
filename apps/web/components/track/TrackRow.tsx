'use client';

import { memo, type ReactElement, type ReactNode } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Artwork } from '@/components/primitives/Artwork';
import { Checkbox } from '@/components/primitives/Checkbox';
import { MarqueeText } from '@/components/player/MarqueeText';
import { Avatar } from '@/components/primitives/Avatar';
import { LikeButton } from '@/components/primitives/LikeButton';
import { CloseIcon, PauseIcon, PlayIcon, RefreshIcon, TrashIcon } from '@/components/icons';
import { formatTime } from '@/lib/format';
import type { PlaylistPerson, Track } from '@/types/track';
import { cn } from '@/lib/utils';
import { DESKTOP_ONLY_LINK } from '@/lib/songPage';
import { reasonLabel, reasonPhrase } from '@/lib/playback/unplayable';
import { showsFocusRing } from '@/lib/playback/shortcuts';

export type TrackRowDensity = 'list' | 'compact';
/** Which palette the row sits in. The queue sheet paints its own sidebar
 *  colours, so its secondary text is not `muted-foreground`. */
export type TrackRowTone = 'default' | 'sidebar';

/** What a tap on an artist's name says offline (see `linksOffline`). */
export const OFFLINE_ARTIST_MESSAGE = "You're offline. Artist pages need a connection.";

const SUBTLE: Record<TrackRowTone, string> = {
  default: 'text-muted-foreground',
  sidebar: 'text-sidebar-foreground/55',
};


export interface TrackRowProps {
  track: Track;
  /** 0-based position; rendered as `index + 1` when `showRank`. */
  index?: number;
  showRank?: boolean;
  showAlbum?: boolean;
  showDuration?: boolean;
  /** This row's track is the player's current one. */
  active?: boolean;
  /** The player is playing: only meaningful together with `active`. */
  playing?: boolean;
  /** Omit to hide the heart entirely (queue, search recents, picker). */
  liked?: boolean;
  /** Start this track. The row hands its own track back, so a list can give
   *  every row the same handler and its props stay stable for React.memo.
   *  Omitting it makes the row inert (the queue sheet's "Now playing" row,
   *  which is a label rather than a control). */
  onPlay?: (track: Track) => void;
  /** Play/pause the current track: used by the leading cell when `active`. */
  onToggle?: () => void;
  onLike?: (track: Track) => void;
  onRemove?: (track: Track) => void;
  /** aria-label for the remove button; search recents names the track. */
  removeLabel?: string;
  /** Extra controls beside the heart (the More menu). */
  trailing?: ReactNode;
  /** `compact` only: a control before the artwork (the queue's drag
   *  handle). */
  leading?: ReactNode;
  /** `compact` only: a mark right before the title (the queue's playing
   *  bars). */
  titleLeading?: ReactNode;
  /** The server has confirmed this track can no longer be streamed. Greys
   *  the row, badges the title, disables its play cell, and turns a click
   *  into an explanation instead of silent nothing. A compact row (the
   *  queue sheet) is greyed the same way, with the same small pill, so a
   *  song radio could not play stays visible in the queue instead of
   *  silently vanishing. The pill's tooltip gives the reason. */
  unavailable?: boolean;
  /** Offline, and this song has no copy on the device: dimmed like an
   *  unavailable row, and a tap says it plays once the connection is back
   *  (the player would skip it). No badge, no replacement: nothing is wrong
   *  with the song. */
  notDownloaded?: boolean;
  /** Offline: the artist's name does not open the artist page (it cannot
   *  load, and the app would land on the Library instead); a tap says why. */
  linksOffline?: boolean;
  /** Opens the find-replacement flow. Only rendered on an unavailable row,
   *  and only where a replacement is actionable (a playlist, or Liked). */
  onReplace?: (track: Track) => void;
  /** Rendered inside the artwork box when the track has no art. Omit and a
   *  track without art gets no box at all, which is what the list rows and
   *  the picker have always done. */
  artworkFallback?: ReactNode;
  /** Overrides `track.artworkUrl` for the artwork image when given (a local
   *  downloaded-file URL, for offline rows). Undefined falls back to the
   *  track's own `artworkUrl`; null renders as no art. */
  artworkSrc?: string | null;
  /** Search overlay shape: desktop play control at the trailing end and
   *  the current title in the ember accent. List rows on phones play from
   *  the row surface; compact rows retain their touch play control. */
  trailingPlayControl?: boolean;
  /** Select mode (copying songs to another playlist): the play column
   *  turns into a tick box, a click anywhere on the row toggles it, and
   *  nothing on the row plays, follows a link or opens a menu. `list`
   *  density only. The row hands its own track back. */
  onSelect?: (track: Track) => void;
  selected?: boolean;
  selectionDisabled?: boolean;
  /** When the song was added ("12 Jun"), shown in select mode on a wide
   *  row, where the menu and heart were. */
  addedLabel?: string;
  /** Who put this song in a collaborative playlist: a small picture after
   *  the artist, and the name too where the row is wide enough. `list`
   *  density only. */
  addedBy?: Pick<PlaylistPerson, 'name' | 'avatarUrl'> | null;
  /** The song's own page (lib/songPage). Set, the cover is a link to it
   *  rather than a play target. `list` density outside select mode only. */
  songHref?: string | null;
  /** The title links to `songHref` too, instead of playing (a desktop
   *  search row: playing is the play button's job there). */
  titleOpensSong?: boolean;
  /** A title that does not fit scrolls on one line (MarqueeText) instead
   *  of being cut with an ellipsis: the phone search row. */
  marqueeTitle?: boolean;
  density?: TrackRowDensity;
  tone?: TrackRowTone;
  className?: string;
}

/** Whether two rendered trailing nodes say the same thing to the row: the
 *  same component, same key, and every prop identical (the same track, the
 *  same handlers). A list rebuilds the trailing element on every render
 *  without it meaning anything new, and this is what lets the memoized row
 *  see through that. */
function shallowNodeEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ea = a as ReactElement;
  const eb = b as ReactElement;
  if (ea.type !== eb.type || ea.key !== eb.key) return false;
  const pa = ea.props as Record<string, unknown>;
  const pb = eb.props as Record<string, unknown>;
  const keys = Object.keys(pa);
  if (keys.length !== Object.keys(pb).length) return false;
  return keys.every((k) => pa[k] === pb[k]);
}

/** Whether two plain objects hold the same values (the added-by person). */
function shallowByEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const oa = a as Record<string, unknown>;
  const ob = b as Record<string, unknown>;
  const keys = Object.keys(oa);
  if (keys.length !== Object.keys(ob).length) return false;
  return keys.every((k) => oa[k] === ob[k]);
}

/** Whether the next props describe the same row as the last. Lists hand
 *  every row stable handlers and pass `playing` to the active row only, so
 *  a play/pause or a song change re-renders the rows that changed and the
 *  memo skips the rest. The trailing menu node and the added-by object are
 *  rebuilt per list render without meaning anything new, so those compare
 *  by what they hold. Exported for the render-counting tests. */
export function trackRowPropsEqual(prev: TrackRowProps, next: TrackRowProps): boolean {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const key of keys) {
    const a = prev[key as keyof TrackRowProps];
    const b = next[key as keyof TrackRowProps];
    if (a === b) continue;
    if (key === 'trailing' && shallowNodeEqual(a, b)) continue;
    if (key === 'addedBy' && shallowByEqual(a, b)) continue;
    return false;
  }
  return true;
}

/** Presentational only: one track line. `list` is the full row used on
 *  collection, album, artist and search pages; `compact` is the tighter
 *  line used in the queue sheet, search recents and the track picker. */
export const TrackRow = memo(function TrackRow({
  track,
  index = 0,
  showRank = false,
  showAlbum = true,
  showDuration,
  active = false,
  playing = false,
  liked,
  onPlay,
  onToggle,
  onLike,
  onRemove,
  removeLabel = 'Remove',
  trailing,
  leading,
  titleLeading,
  unavailable = false,
  notDownloaded = false,
  linksOffline = false,
  onReplace,
  artworkFallback,
  artworkSrc,
  trailingPlayControl = false,
  onSelect,
  selected = false,
  selectionDisabled,
  addedLabel,
  addedBy,
  songHref,
  titleOpensSong = false,
  marqueeTitle = false,
  density = 'list',
  tone = 'default',
  className,
}: TrackRowProps) {
  const compact = density === 'compact';
  const selecting = !!onSelect && !compact && !trailingPlayControl;
  const showTime = showDuration ?? !compact;
  // An unavailable track can't actually start (the server has confirmed
  // yt-dlp can't fetch it), so clicking it explains why instead of
  // silently doing nothing.
  const playOrToast = onPlay
    ? () => {
        if (unavailable) {
          toast.message(`Couldn't play "${track.title}": ${reasonPhrase(track.unavailableReason)}.`);
          return;
        }
        if (notDownloaded) {
          toast.message(`"${track.title}" isn't downloaded. It plays once you're back online.`);
          return;
        }
        onPlay(track);
      }
    : undefined;
  const duration = formatTime(track.durationSec, { empty: '--:--' });
  // `artworkSrc` (a downloaded file's local URL) wins when given; undefined
  // means "no override" and falls back to the track's own remote URL.
  const resolvedArtworkUrl = artworkSrc !== undefined ? artworkSrc : track.artworkUrl;
  const hasArtwork = !!resolvedArtworkUrl || artworkFallback !== undefined;
  // Where the song's own page is reachable from the row: the cover always
  // (when given a page), the title only where the caller asks for it.
  const coverLink = !compact && !selecting && songHref ? songHref : null;
  const titleLink = !selecting && titleOpensSong ? songHref ?? null : null;
  // A link inside the row: following it is never also a click on the row.
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

  const cover = hasArtwork ? (
    <Artwork
      src={resolvedArtworkUrl}
      size="xs"
      // A list can be thousands of rows (Liked, a long queue): covers off
      // screen wait until they are scrolled near.
      loading="lazy"
      className={cn(
        'rounded shrink-0 bg-art',
        !resolvedArtworkUrl && 'grid place-items-center text-foreground/20',
      )}
    >
      {artworkFallback}
    </Artwork>
  ) : null;
  const artwork = cover && coverLink ? (
    <Link
      href={coverLink}
      onClick={stop}
      aria-label={`Open ${track.title}`}
      data-testid="track-row-cover-link"
      className={cn('shrink-0 rounded', DESKTOP_ONLY_LINK)}
    >
      {cover}
    </Link>
  ) : cover;

  const remove = onRemove ? (
    <Button
      variant="ghost"
      size="icon"
      className={cn(
        'text-muted-foreground hover:text-foreground',
        compact
          ? 'h-7 w-7 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 max-md:opacity-100 transition-opacity'
          : 'h-8 w-8',
      )}
      // Compact rows play on a single click, so the remove press must not
      // reach the row underneath.
      onClick={(e) => { e.stopPropagation(); onRemove(track); }}
      aria-label={removeLabel}
    >
      {compact ? <CloseIcon className="h-3.5 w-3.5" /> : <TrashIcon className="h-3.5 w-3.5" />}
    </Button>
  ) : null;

  const like = liked !== undefined && onLike ? <LikeButton liked={liked} onToggle={() => onLike(track)} /> : null;

  const replace = unavailable && onReplace ? (
    <Button
      variant="ghost"
      size="icon"
      className="h-8 w-8 text-ember hover:text-ember"
      onClick={(e) => { e.stopPropagation(); onReplace(track); }}
      aria-label="Find replacement"
      title="Find replacement"
    >
      <RefreshIcon className="h-3.5 w-3.5" />
    </Button>
  ) : null;

  // The search overlay's control. Hidden with opacity rather than removed,
  // so the space it takes is already reserved and nothing shifts when a
  // hover reveals it; opacity-0 still leaves it clickable and in the tab
  // order, which is what makes keyboard focus able to reveal it at all.
  // `size-hit md:size-8` is the app's touch convention (40px phone / 32px
  // desktop); 40px is also the xs artwork
  // height, so a compact row keeps its height on a phone.
  const playControl = trailingPlayControl ? (
    <Button
      variant="ghost"
      size="icon"
      data-testid="track-row-play"
      className={cn(
        'size-hit md:size-8 transition-opacity',
        active
          ? 'text-ember hover:text-ember'
          : 'text-muted-foreground hover:text-foreground opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 max-md:opacity-100',
      )}
      onClick={(e) => {
        e.stopPropagation();
        if (active) onToggle?.();
        else playOrToast?.();
      }}
      disabled={unavailable}
      aria-label={
        unavailable
          ? `"${track.title}" is unavailable`
          : active
            ? playing
              ? `Pause ${track.title}`
              : `Resume ${track.title}`
            : `Play ${track.title}`
      }
    >
      {active && playing ? <PauseIcon className="h-3.5 w-3.5" /> : <PlayIcon className="h-3.5 w-3.5" />}
    </Button>
  ) : null;

  /** The current row's mark when `trailingPlayControl` is on: the title in
   *  the ember accent, in both the playing and the paused state, and no
   *  glyph beside it. The button's own icon is the only thing that says
   *  which of the two it is. */
  const emberTitle = trailingPlayControl && active && 'text-ember';

  /** The small "UNAVAILABLE" pill by a greyed title (the owner's pick,
   *  /dizajn/unplayable option B). Never cut: the title gives way first. */
  const unavailablePill = unavailable ? (
    <span
      data-testid="unavailable-badge"
      title={reasonLabel(track.unavailableReason)}
      className={cn(
        'shrink-0 rounded-full border px-inset font-semibold uppercase',
        compact
          ? cn('border-sidebar-border text-[10px] tracking-wider', SUBTLE[tone])
          // Never wider than the row: on the narrowest one it cuts rather
          // than spilling under the buttons.
          : 'min-w-0 max-w-full justify-self-start truncate text-[10px] tracking-wide text-muted-foreground',
      )}
    >
      Unavailable
    </span>
  ) : null;

  if (compact) {
    return (
      <div
        onClick={playOrToast}
        data-unavailable={unavailable ? 'true' : undefined}
        data-not-downloaded={notDownloaded ? 'true' : undefined}
        className={cn(
          'group flex items-center gap-3 px-3 py-2 rounded-md transition-colors',
          onPlay && 'cursor-pointer hover:bg-card',
          active && !trailingPlayControl && 'text-ember',
          (unavailable || notDownloaded) && 'opacity-60',
          className,
        )}
      >
        {leading}
        {artwork}
        <div className="min-w-0 flex-1">
          <div data-testid="track-row-title" className={cn('flex min-w-0 items-center gap-cluster text-sm font-medium', emberTitle)}>
            {titleLeading}
            {marqueeTitle ? (
              <div className="min-w-0 flex-1">
                <MarqueeText text={track.title} />
              </div>
            ) : (
              <span className="truncate">{track.title}</span>
            )}
            {unavailablePill}
          </div>
          {/* Plain text, not a link: these rows sit inside a sheet, a
              recents list and a picker, where a stray navigation would
              throw away what the user was doing. */}
          <div className={cn('truncate text-xs', SUBTLE[tone])}>{track.artist}</div>
        </div>
        {showTime && <div className={cn('text-xs tabular-nums', SUBTLE[tone])}>{duration}</div>}
        {playControl}
        {trailing}
        {like}
        {remove}
      </div>
    );
  }

  return (
    <div
      data-testid="track-row"
      data-unavailable={unavailable ? 'true' : undefined}
      data-not-downloaded={notDownloaded ? 'true' : undefined}
      data-selected={selecting ? String(selected) : undefined}
      tabIndex={selecting || onPlay ? 0 : undefined}
      role="group"
      aria-label={track.title}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
        // Space on a row focused by a click (no focus ring) is left to the
        // player's play/pause (lib/playback/shortcuts).
        if (e.key === ' ' && !showsFocusRing(e.currentTarget)) return;
        e.preventDefault();
        if (selecting) onSelect?.(track);
        else playOrToast?.();
      }}
      onClick={(e) => {
        if (e.detail > 1 || (e.target as HTMLElement).closest('button, a, input, [role="checkbox"], [role="menuitem"]')) return;
        if (selecting) onSelect?.(track);
        else playOrToast?.();
      }}
      className={cn(
        'group grid gap-3 items-center py-2 rounded-md cursor-pointer hover:bg-card transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        selecting ? 'grid-cols-[40px_minmax(0,1fr)_auto]' : 'grid-cols-[minmax(0,1fr)_auto]',
        trailingPlayControl
          ? (showAlbum ? '@3xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_60px_auto]' : '@3xl:grid-cols-[minmax(0,1fr)_60px_auto]')
          : (showAlbum ? '@3xl:grid-cols-[40px_minmax(0,1fr)_minmax(0,1fr)_60px_auto]' : '@3xl:grid-cols-[40px_minmax(0,1fr)_60px_auto]'),
        active && !trailingPlayControl && 'text-ember',
        (unavailable || notDownloaded) && 'opacity-60',
        selecting && selected && 'bg-ember/10 hover:bg-ember/15',
        className,
      )}
    >
      {selecting && (
        <Checkbox disabled={selectionDisabled} checked={selected} onChange={() => onSelect(track)} label={`Select ${track.title}`} className="justify-self-center" />
      )}
      {!trailingPlayControl && !selecting && (
        <div className="relative hidden @3xl:grid place-items-center h-8 w-8">
          {showRank && !active && (
            <span className="pointer-events-none absolute inset-0 grid place-items-center text-sm tabular-nums text-muted-foreground group-hover:opacity-0 group-focus-within:opacity-0 transition-opacity">
              {index + 1}
            </span>
          )}
          <Button
            variant="ghost"
            size="icon"
            className={cn('h-8 w-8', showRank && !active && 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 transition-opacity')}
            onClick={(e) => { e.stopPropagation(); if (active) onToggle?.(); else playOrToast?.(); }}
            disabled={unavailable}
            aria-label={unavailable ? 'Unavailable' : active && playing ? 'Pause' : 'Play'}
          >
            {active && playing ? <PauseIcon className="h-3.5 w-3.5" /> : <PlayIcon className="h-3.5 w-3.5" />}
          </Button>
        </div>
      )}

      <div data-testid="track-row-title-cell" className="flex items-center gap-3 min-w-0">
        {artwork}
        <div
          className={cn(
            'min-w-0',
            // The pill sits beside the title where the row has room; on a
            // narrow one (a phone row's buttons leave about 100px) it takes
            // the artist's line instead, so the title and the pill both read
            // in full.
            unavailable && 'grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] items-center gap-x-cluster @md:grid-cols-[minmax(0,max-content)_minmax(0,1fr)]',
          )}
        >
          <div
            data-testid="track-row-title"
            title={titleLink && !marqueeTitle ? track.title : undefined}
            className={cn(
              marqueeTitle ? 'min-w-0' : 'truncate',
              'text-sm font-semibold',
              emberTitle,
              unavailable && 'col-span-2 text-muted-foreground @md:col-span-1',
            )}
          >
            {titleLink ? (
              <Link
                href={titleLink}
                onClick={stop}
                data-testid="track-row-title-link"
                className={cn('hover:underline', DESKTOP_ONLY_LINK, marqueeTitle ? 'block' : 'inline-block max-w-full truncate align-top')}
              >
                {marqueeTitle ? <MarqueeText text={track.title} /> : track.title}
              </Link>
            ) : marqueeTitle ? (
              <MarqueeText text={track.title} />
            ) : (
              track.title
            )}
          </div>
          {unavailablePill}
          <div className={cn('truncate text-xs text-muted-foreground', unavailable && 'hidden @md:col-span-2 @md:block')}>
            {/* Who added it leads the line, so a narrow row cuts the
                artist rather than the picture; the name follows the artist
                where the row is wide enough. */}
            {addedBy && (
              <span
                data-testid="track-row-added-by"
                title={`Added by ${addedBy.name}`}
                aria-label={`Added by ${addedBy.name}`}
                className="mr-inset inline-flex align-text-bottom"
              >
                <Avatar
                  src={addedBy.avatarUrl}
                  name={addedBy.name}
                  className="size-3.5 bg-ember text-[8px] text-ember-foreground"
                />
              </span>
            )}
            {track.artistId && !selecting ? (
              // stopPropagation so following the artist link never counts as
              // a click on the row.
              <Link
                href={`/artist/${track.artistId}`}
                onClick={(e) => {
                  e.stopPropagation();
                  if (!linksOffline) return;
                  e.preventDefault();
                  toast.message(OFFLINE_ARTIST_MESSAGE);
                }}
                className="hover:underline"
              >
                {track.artist}
              </Link>
            ) : (
              track.artist
            )}
            {addedBy && (
              <span aria-hidden="true" className="hidden @md:inline">
                {` · added by ${addedBy.name}`}
              </span>
            )}
          </div>
        </div>
      </div>

      {showAlbum && <div data-testid="track-row-album-cell" className="hidden @3xl:block truncate text-sm text-muted-foreground">{track.album}</div>}
      <div className="hidden @3xl:block text-sm text-muted-foreground text-center tabular-nums">{showTime ? duration : ''}</div>

      {selecting ? (
        // Where the menu and heart were: the duration on a narrow row (its
        // own column is hidden there), the date added on a wide one.
        <div className="text-right text-sm tabular-nums text-muted-foreground">
          <span className="@3xl:hidden">{showTime ? duration : ''}</span>
          <span data-testid="track-row-added" className="hidden w-20 truncate @3xl:block">{addedLabel ?? ''}</span>
        </div>
      ) : (
        <div className="flex items-center gap-1">
          {playControl}
          {like}
          {trailing}
          {replace}
          {remove}
        </div>
      )}
    </div>
  );
}, trackRowPropsEqual);
