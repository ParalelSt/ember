import type { Track } from '@/types/track';

/** The song's own page (/track/<videoId>), or null for a song that has
 *  none: only YouTube songs do (an upload or a radio station has no
 *  shareable page). The same rule the Share button uses. */
export function songPageHref(track: Pick<Track, 'source' | 'sourceId'> | null | undefined): string | null {
  if (!track || track.source !== 'youtube' || !track.sourceId) return null;
  return `/track/${encodeURIComponent(track.sourceId)}`;
}

/** The artist's page, or null when the artist id is not known. */
export function artistPageHref(track: Pick<Track, 'artistId'> | null | undefined): string | null {
  return track?.artistId ? `/artist/${encodeURIComponent(track.artistId)}` : null;
}

/** Song-title links in rows, cards and the desktop player bar answer clicks
 *  on desktop only. On a phone a tap on the title must play the song (or open
 *  the player), like the rest of the row: there the song page opens only from
 *  the full-screen player. The tap falls through to the row underneath. */
export const DESKTOP_ONLY_LINK = 'pointer-events-none md:pointer-events-auto';
