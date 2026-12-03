'use client';

import type { MouseEvent } from 'react';
import { MarqueeText } from '@/components/player/MarqueeText';
import { PlayheadSeekBar } from '@/components/player/SeekBar';
import { UnplayableMessage, useUnplayableMessage } from '@/components/player/UnplayableMessage';
import { useSwipeSlide } from '@/hooks/player/useSwipeSlide';
import { Artwork } from '@/components/primitives/Artwork';
import { Button } from '@/components/ui/button';
import { NextIcon, PauseIcon, PlayIcon, ShuffleIcon } from '@/components/icons';
import { useTrackArtSrc } from '@/lib/offlineNative';
import { usePlayerStore } from '@/stores/usePlayerStore';
import { cn } from '@/lib/utils';
import { isLiveTrack } from '@/lib/radio/station';
import Link from 'next/link';
import { songPageHref } from '@/lib/songPage';
import type { Track } from '@/types/track';

/** The player bar's chrome: the strip's own background and its top border.
 *  No safe-area stand-off here: MobileNav below it is the bottom-most
 *  element in the shell, so it alone carries the safe-area lift (applying
 *  it here too left an empty band under the seek line). On the <footer>
 *  rather than on either layout inside it, so the two cannot disagree, and
 *  shared with the design gallery's preview so that cannot drift either. */
export const PLAYER_BAR_CHROME =
  'shrink-0 bg-sidebar border-t border-sidebar-border flex flex-col';

/** Play/pause: a 48px hit box (what a finger presses) with a smaller 40px
 *  solid white disc drawn inside it, so the button sits in proportion with
 *  the 56px artwork without the tap target shrinking with it. The glyph is
 *  half the disc (20px), the same ratio the desktop disc uses. */
function BarPlayButton({ playing, onToggle }: { playing: boolean; onToggle: () => void }) {
  const Glyph = playing ? PauseIcon : PlayIcon;
  return (
    <Button
      size="icon"
      variant="ghost"
      onClick={onToggle}
      aria-label={playing ? 'Pause' : 'Play'}
      className="size-12 shrink-0 rounded-full text-foreground"
    >
      <span
        data-testid="phone-play-disc"
        className="flex size-10 items-center justify-center rounded-full bg-foreground text-background"
      >
        {/* The play triangle's weight sits left of its box: a whole pixel
            nudge centres it at 20px and keeps it crisp. */}
        <Glyph className="size-5" />
      </span>
    </Button>
  );
}

export interface PhonePlayerBarProps {
  track: Track;
  playing: boolean;
  duration: number;
  onToggle: () => void;
  onSeek: (sec: number) => void;
  onNext: () => void;
  /** A swipe right on the bar. */
  onPrev: () => void;
  /** Opens the full-screen view: a tap anywhere on the row except the
   *  buttons. Previous and the queue live there. */
  onOpen: () => void;
  /** The bar's message about a song that could not play: a tap on a
   *  passing failure tries it again, any other opens the queue. */
  onRetry?: () => void;
  onOpenQueue?: () => void;
}

/**
 * The phone player bar: the old one-row shape, stripped to what a glance
 * needs. A 56px artwork, the song name (16px, scrolling with MarqueeText
 * when it overflows) and artist (14px), play/pause (a 40px disc in a 48px
 * hit box), shuffle just left of it and next just right (plain 24px glyphs
 * in 48px hit boxes); the thin seek line under all of it. Previous and the
 * queue are not here: they live on the full-screen NowPlaying view, which a
 * tap on the bar opens. The name gets about 128px at a 390px phone (98px at
 * 360): the always-there shuffle took 48px off it.
 *
 * The strip's own background, border and safe-area stand-off are not here:
 * they are PLAYER_BAR_CHROME above, on the <footer> that holds whichever of
 * the two bars the window calls for.
 */
export function PhonePlayerBar({
  track,
  playing,
  duration,
  onToggle,
  onSeek,
  onNext,
  onPrev,
  onOpen,
  onRetry,
  onOpenQueue,
}: PhonePlayerBarProps) {
  // Prefer a downloaded copy's own local art over the remote URL, the same
  // way the desktop bar's NowPlayingSummary does.
  const artSrc = useTrackArtSrc(track);
  // A song that could not play: the bar says so in place of the song for a
  // few seconds (or until the listener acts, when the music stopped).
  const unplayable = useUnplayableMessage();
  // Swipe the bar left for the next song, right for the one before: the bar
  // follows the finger, slides out past the threshold with the new song
  // sliding in, and springs back short of it.
  const swipe = useSwipeSlide({ onNext, onPrev });
  // The store's own toggle, same as the full-screen player's: it keeps the
  // current song playing and shuffles only what is upcoming.
  const shuffleOn = usePlayerStore((s) => s.shuffle);
  const toggleShuffle = usePlayerStore((s) => s.toggleShuffle);

  // The whole row opens the full-screen view, except the buttons: pressing
  // play must only play, and next only skip.
  const openUnlessButton = (e: MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, a')) return;
    onOpen();
  };
  const songHref = songPageHref(track);

  return (
    <div data-testid="phone-player-bar" data-no-tab-swipe className="flex flex-col">
      <div
        data-testid="phone-player-row"
        onClick={openUnlessButton}
        {...swipe}
        className="flex cursor-pointer items-center gap-block pl-block pr-block pt-row pb-cluster"
      >
        {unplayable ? (
          <div data-testid="phone-player-title-row" className="flex min-w-0 flex-1 items-center gap-row">
            <UnplayableMessage size="bar" onRetry={onRetry} onOpenQueue={onOpenQueue} />
          </div>
        ) : (
          // A real button, not a div in a clickable row: a keyboard or
          // screen-reader user could not reach the full-screen view any
          // other way. Not while the message shows: it has its own buttons.
          <div data-testid="phone-player-title-row" className="flex min-w-0 flex-1 items-center gap-row text-left">
            <button type="button" onClick={onOpen} aria-label="Open player" className="shrink-0 rounded-md">
              <Artwork src={artSrc} className="size-art-bar shrink-0 rounded-md bg-art" />
            </button>
            {/* min-w-0 flex-1: the marquee's box is sized by the row, never by
                the title inside it, which is what keeps measuring it stable. */}
            <div className="min-w-0 flex-1">
              {songHref ? (
                <Link href={songHref} onClick={(e) => e.stopPropagation()} className="block min-w-0 hover:underline">
                  <MarqueeText text={track.title} className="text-base font-semibold" />
                </Link>
              ) : <MarqueeText text={track.title} className="text-base font-semibold" />}
              <div className="truncate text-sm text-muted-foreground" title={track.artist}>
                {track.artistId ? <Link href={`/artist/${track.artistId}`} onClick={(e) => e.stopPropagation()} className="hover:underline">{track.artist}</Link> : track.artist}
              </div>
            </div>
          </div>
        )}

        {/* Hit boxes touch: the glyphs' own margins space them. */}
        <div className="flex shrink-0 items-center">
          {/* Always here, on any queue (not only playlists, unlike the
              full-screen player's): the bar's whole point is a shuffle
              within reach. A real button, so openUnlessButton ignores it. */}
          <Button
            size="icon"
            variant="ghost"
            onClick={toggleShuffle}
            aria-label={shuffleOn ? 'Shuffle off' : 'Shuffle'}
            aria-pressed={shuffleOn}
            className={cn(
              'size-12 shrink-0 rounded-full',
              shuffleOn ? 'text-ember hover:text-ember' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <ShuffleIcon className="size-6" />
          </Button>
          <BarPlayButton playing={playing} onToggle={onToggle} />
          <Button
            size="icon"
            variant="ghost"
            onClick={onNext}
            aria-label="Next"
            className="size-12 shrink-0 rounded-full text-foreground"
          >
            <NextIcon data-testid="phone-next-glyph" className="size-6" />
          </Button>
        </div>
      </div>

      {/* The progress slider along the bottom edge: visible, draggable,
          no labels. Outside the row, so dragging it never opens anything. */}
      {/* Lined up with the row above (the owner's "Aligned", then "12px
          left"): the line starts under the artwork (16px in) and ends under
          the next icon. The row keeps 16px on the right and next's 48px hit
          box puts its 24px glyph 12px inside that, so the icon (and the
          line) end 28px from the edge. */}
      {/* A live station has no progress to show: no line. */}
      <PlayheadSeekBar live={isLiveTrack(track)} duration={duration} onSeek={onSeek} className="pl-block pr-[28px] -mt-1" />
    </div>
  );
}
