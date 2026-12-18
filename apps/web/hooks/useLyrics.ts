'use client';

import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useQuery } from '@/hooks/useHydrationSafeQuery';
import { isLiveTrack } from '@/lib/radio/station';
import type { Track } from '@/types/track';
import { fetchLyrics, hasLyrics, type LyricsResult } from '@/lib/lyrics/fetch';
import { readSavedLyrics, saveLyrics } from '@/lib/offline/lyrics';
import { isOnlineNow } from '@/stores/useConnectivity';
import { NO_ANSWER_MESSAGE } from '@/lib/connectionBlip';

export { LYRICS_BUSY_MESSAGE, type LyricsLine, type LyricsResult } from '@/lib/lyrics/fetch';

const LYRICS_STALE_MS = 60 * 60 * 1000;

// 'v2' marks the LRCLib-synced shape, bumping it invalidates any React
// Query cache entries from the Genius-only era so users see synced lyrics
// without having to hard-refresh first.
export const lyricsQueryKey = (trackId: string | null) => ['lyrics', 'v2', trackId] as const;

/** A song's lyrics: the copy saved with its download first (online or
 *  not), then the server. A saved "no lyrics" is the answer offline only:
 *  online the server is asked again, and words it has found since replace
 *  the saved copy. */
export async function lyricsFor(track: Track): Promise<LyricsResult> {
  const saved = await readSavedLyrics(track.id);
  const online = isOnlineNow();
  if (saved && (hasLyrics(saved) || !online)) return saved;
  // Nothing saved and no connection: the view's "can't reach Ember" line,
  // without a request that cannot succeed.
  if (!online) throw new Error(NO_ANSWER_MESSAGE);
  const fresh = await fetchLyrics(track.title, track.artist, track.durationSec ?? 0);
  if (saved && hasLyrics(fresh)) void saveLyrics(track.id, fresh).catch(() => {});
  return fresh;
}

/** Lazy lyrics fetch. Only fires when `enabled` flips true (e.g. when the
 *  user opens the lyrics sheet). Cached per track for an hour.
 *
 *  `next`, the song after this one: once this song's lyrics are in, its
 *  lyrics are fetched into the cache too (online only, one request, never
 *  for a song already cached), so they show at once when it starts. */
export function useQueryLyrics(track: Track | null, enabled: boolean, next: Track | null = null) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: lyricsQueryKey(track?.id ?? null),
    queryFn: () => lyricsFor(track!),
    // A live radio station has no lyrics to look up.
    enabled: enabled && !!track && !isLiveTrack(track),
    staleTime: LYRICS_STALE_MS,
    retry: false,
    // Runs with no connection too: the saved copy needs no server. (The
    // default pauses every query while offline.)
    networkMode: 'always',
  });

  const settled = enabled && !!track && query.status !== 'pending';
  useEffect(() => {
    if (!settled || !next || next.id === track?.id || isLiveTrack(next) || !isOnlineNow()) return;
    const queryKey = lyricsQueryKey(next.id);
    if (client.getQueryState(queryKey)?.data !== undefined) return;
    // prefetchQuery never throws; a failure leaves the cache empty and the
    // lyrics view asks again when it opens.
    void client.prefetchQuery({ queryKey, queryFn: () => lyricsFor(next), staleTime: LYRICS_STALE_MS, retry: false });
  }, [settled, next?.id, track?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  return query;
}
