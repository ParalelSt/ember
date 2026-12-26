'use client';

import Link from 'next/link';
import { Artwork } from '@/components/primitives/Artwork';
import { MarqueeText } from '@/components/player/MarqueeText';
import { useTrackArtSrc } from '@/lib/offlineNative';
import { cn } from '@/lib/utils';
import type { Track } from '@/types/track';
import { DESKTOP_ONLY_LINK, songPageHref } from '@/lib/songPage';

/** 'sm' is the player bar's left cluster (artwork beside one line each);
 *  'lg' is the full-screen view's header, whose artwork is a separate block
 *  above it, so this only draws the title and artist there. */
export type NowPlayingSummarySize = 'sm' | 'lg';

// On phones the bar's artist link is inert so the tap falls through to the
// wrapper, which opens the full-screen view; artist navigation happens from
// inside that view instead. Desktop keeps the direct link.
const ARTIST_LINK: Record<NowPlayingSummarySize, string> = {
  sm: cn('hover:underline', DESKTOP_ONLY_LINK),
  lg: 'hover:underline',
};

const ARTIST_ROW: Record<NowPlayingSummarySize, string> = {
  sm: 'truncate text-xs text-muted-foreground',
  lg: 'mt-1 truncate text-sm text-muted-foreground',
};

export interface NowPlayingSummaryProps {
  track: Track | null;
  size: NowPlayingSummarySize;
  /** Tap handler for the whole cluster (the bar opens the full-screen view
   *  with it on phones). */
  onOpen?: () => void;
  /** Render the artist as a link to its page when the track has an artistId. */
  artistLink?: boolean;
  /** For a view that has to close itself before navigating (the full-screen
   *  player): a tap on the artist hands it the artist page instead of
   *  following the link, so it can close first and go after. */
  onArtistOpen?: (href: string) => void;
  /** Only 'lg': scroll an overflowing title while the view is on screen. */
  marquee?: boolean;
  /** Only 'lg': tapping the title opens the song's page (the full-screen
   *  view closes itself first). Omit and the title is plain text. */
  onTitleOpen?: () => void;
  className?: string;
}

/** Artwork, title and artist for the track that is playing. */
export function NowPlayingSummary({
  track,
  size,
  onOpen,
  artistLink = true,
  onArtistOpen,
  marquee,
  onTitleOpen,
  className,
}: NowPlayingSummaryProps) {
  // Prefer a downloaded copy's own local art (offline, or just to save data)
  // over the remote artworkUrl; shared with NowPlaying's full-screen artwork.
  const artSrc = useTrackArtSrc(track);

  const artistHref = track?.artistId ? `/artist/${track.artistId}` : null;
  const artist = artistLink && artistHref ? (
    <Link
      href={artistHref}
      // stopPropagation keeps a click off the cluster's own open handler.
      onClick={(e) => {
        e.stopPropagation();
        if (onArtistOpen) {
          e.preventDefault();
          onArtistOpen(artistHref);
        }
      }}
      className={ARTIST_LINK[size]}
    >
      {track?.artist}
    </Link>
  ) : (
    track?.artist ?? ''
  );

  if (size === 'lg') {
    return (
      // flex-1: the title block takes whatever the row's button cluster
      // leaves, so the marquee's box is sized by the row and never by the
      // title inside it. Shrink-to-fit here would make the box depend on
      // its own content, which is a loop waiting to happen.
      <div className={cn('min-w-0 flex-1', className)}>
        {onTitleOpen ? (
          <button type="button" onClick={onTitleOpen} data-testid="now-playing-title" className="block w-full min-w-0 text-left">
            <MarqueeText text={track?.title ?? ''} active={marquee} className="text-2xl font-bold tracking-tight" />
          </button>
        ) : (
          <MarqueeText text={track?.title ?? ''} active={marquee} className="text-2xl font-bold tracking-tight" />
        )}
        <div className={ARTIST_ROW.lg}>{artist}</div>
      </div>
    );
  }

  return (
    <div
      onClick={onOpen}
      className={cn('flex items-center gap-3 min-w-0 flex-1 cursor-pointer md:cursor-default', className)}
    >
      {artSrc && (
        <Artwork src={artSrc} size="sm" className="rounded-md bg-art shrink-0" />
      )}
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-semibold" title={track?.title ?? ''}>
          {songPageHref(track) ? (
            <Link href={songPageHref(track)!} onClick={(e) => e.stopPropagation()} className={cn('hover:underline', DESKTOP_ONLY_LINK)}>
              {track?.title}
            </Link>
          ) : track?.title ?? 'Nothing playing'}
        </div>
        <div className={ARTIST_ROW.sm} title={track?.artist ?? ''}>
          {artist}
        </div>
      </div>
    </div>
  );
}
