'use client';

import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { experimental_streamedQuery as streamedQuery, skipToken } from '@tanstack/react-query';
import { useQuery } from '@/hooks/useHydrationSafeQuery';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import { logger } from '@/lib/logger/client';
import { searchCrumbData } from '@/lib/logger/crumbs';
import { QK } from '@/hooks/useLibrary';
import { useVoiceSearch } from '@/hooks/useVoiceSearch';
import {
  useQueryRecentSearches,
  useExecuteAddRecentSearch,
  useExecuteRemoveRecentSearch,
  useExecuteClearRecentSearches,
} from '@/hooks/useRecentSearches';
import { useTrackActions } from '@/hooks/useTrackActions';
import { useOnline } from '@/lib/useOnline';
import { detectShell } from '@/lib/playback/detectShell';
import { isIosApp } from '@/lib/playback/nativePlatform';
import { micUnavailableMessage } from '@/lib/speech/messages';
import { addSearchChunk, EMPTY_SEARCH_PARTS, type SearchChunk, type SearchParts } from '@/lib/search/types';
import { localMatches, normalizeForSearch } from '@/lib/search/rank';
import { buildSearchView } from '@/lib/search/view';
import type { PlaybackContext, Track } from '@/types/track';

/** How long after a rate limit (429) the search asks again by itself. */
export const SEARCH_RATE_LIMIT_RETRY_MS = 10_000;

/** Pinned own matches per normalized query, so Back from a song page (which
 *  remounts the hook) shows the results in the order they had. Bounded to
 *  the last few queries; typing a new query drops that query's entry so a
 *  fresh search ranks live. */
const PINNED_MAX = 10;
const pinnedCache = new Map<string, Track[]>();
function pinOwn(q: string, own: Track[]) {
  const key = normalizeForSearch(q);
  pinnedCache.delete(key);
  pinnedCache.set(key, own);
  while (pinnedCache.size > PINNED_MAX) pinnedCache.delete(pinnedCache.keys().next().value as string);
}
/** Test hook: forget every pinned query. */
export function clearPinnedOwnForTests() {
  pinnedCache.clear();
}

function statusOf(error: unknown): number | undefined {
  return (error as { status?: number } | null)?.status;
}

/** Passes the chunks through, and turns the server's `error` line into a
 *  thrown error only when nothing at all came back (as the one-shot search
 *  did): uploads, artists or albums that did arrive stay on screen. */
export async function* failWhenNothingFound(chunks: AsyncIterable<SearchChunk>): AsyncGenerator<SearchChunk> {
  let found = false;
  for await (const chunk of chunks) {
    if (chunk.type === 'error') {
      if (!found) throw Object.assign(new Error(chunk.error), { status: chunk.status });
      continue;
    }
    if (
      chunk.type === 'artists'
        ? chunk.artists.length > 0
        : chunk.type === 'albums'
          ? chunk.albums.length > 0
          : 'tracks' in chunk && chunk.tracks.length > 0
    ) {
      found = true;
    }
    yield chunk;
  }
}

/** Everything the search page and the search overlay need, pulled into one
 *  place so results, recents and error copy stay identical between them
 *  (they are two different chrome around the same query). Keep every string
 *  here exactly as the page originally had it: the page and the overlay
 *  tests both assert on it. */
export function useSearchQuery(initialQ = '') {
  const [q, setQ] = useState(initialQ);
  const [debouncedQ, setDebouncedQ] = useState(initialQ);
  // A search brought back as it was left (the trail's Search crumb): its
  // results come straight from the cache, not refetched under the listener.
  const [restoredQ, setRestoredQ] = useState<string | null>(null);
  const isOnline = useOnline();
  const trackActions = useTrackActions();

  const { data: recentTracks = [] } = useQueryRecentSearches();
  const addRecentTrack = useExecuteAddRecentSearch();
  const removeRecentTrack = useExecuteRemoveRecentSearch();
  const clearRecentTracks = useExecuteClearRecentSearches();

  // Spoken words fill the input live; the debounce below turns them into a
  // search exactly like typing.
  const voice = useVoiceSearch((text) => setQ(text));

  useEffect(() => {
    // Trim during debounce so " " / "   abc   " collapse to "" / "abc" ,
    // pressing space alone (or starting/ending with whitespace) no longer
    // triggers a search.
    const t = setTimeout(() => {
      const next = q.trim();
      // Low priority: the settled query swapping the results (and the
      // streamed answer growing them) must never outrank the keystroke
      // the listener is mid-way through typing.
      startTransition(() => {
        setDebouncedQ((cur) => {
          if (next !== cur) pinnedCache.delete(normalizeForSearch(next));
          return next;
        });
      });
    }, 250);
    return () => clearTimeout(t);
  }, [q]);

  // An empty query still fetches: /api/search answers it with the trending
  // chart (see the API route), so the empty state has real tracks instead
  // of a "Trending" heading over nothing.
  //
  // Streamed: each group (uploads, artists + songs, videos) lands in the
  // cache as it arrives, so the list grows while the search is still
  // running. 'replace' keeps what is on screen during a refetch instead of
  // blanking it.
  const { data: parts, isFetching, error } = useQuery({
    queryKey: QK.search(debouncedQ),
    queryFn: streamedQuery<SearchChunk, SearchParts, ReturnType<typeof QK.search>>({
      streamFn: ({ signal }) => failWhenNothingFound(api.searchStream(debouncedQ, signal)),
      reducer: addSearchChunk,
      initialValue: EMPTY_SEARCH_PARTS,
      refetchMode: 'replace',
    }),
    enabled: isOnline,
    ...(restoredQ !== null && restoredQ === debouncedQ ? { staleTime: Infinity } : null),
    retry: false,
    // A rate limit passes: ask again on our own, or "Searching too fast"
    // stayed up for good (window focus does not refetch here) until the
    // listener changed the text.
    refetchInterval: (query) => (statusOf(query.state.error) === 429 ? SEARCH_RATE_LIMIT_RETRY_MS : false),
  });

  // The listener's own matching songs, from lists the app already holds
  // (liked songs are always loaded for the hearts, recently played often
  // is): read from the cache, never fetched just for this, so they show
  // the moment the query settles.
  const { data: liked } = useQuery<Track[]>({ queryKey: QK.likes, queryFn: skipToken });
  const { data: history } = useQuery<Track[]>({ queryKey: QK.history, queryFn: skipToken });
  const liveOwn = useMemo(
    () => localMatches(debouncedQ, [liked, recentTracks, history]),
    [debouncedQ, liked, recentTracks, history],
  );
  // Own matches are pinned for the query once its search has finished, or
  // the moment a result is played. Playing saves the song to recent
  // searches and history, which would otherwise pull it up into the own
  // matches at the top of the list while it is on screen.
  const [pinned, setPinned] = useState<{ q: string; own: Track[] } | null>(() => {
    const own = pinnedCache.get(normalizeForSearch(initialQ));
    return own ? { q: initialQ, own } : null;
  });
  const settled = !!parts?.done;
  useEffect(() => {
    if (settled && pinned?.q !== debouncedQ) {
      pinOwn(debouncedQ, liveOwn);
      setPinned({ q: debouncedQ, own: liveOwn });
    }
  }, [settled, pinned, debouncedQ, liveOwn]);
  // One crumb per settled search (or one that failed): the length and the
  // counts, never the words. Not for the empty query (the Trending list).
  const loggedSearch = useRef<string | null>(null);
  useEffect(() => {
    if (!debouncedQ || loggedSearch.current === debouncedQ) return;
    if (!settled && !error) return;
    loggedSearch.current = debouncedQ;
    logger.breadcrumb('search', 'search submitted', searchCrumbData(debouncedQ, parts, error ? statusOf(error) ?? 0 : undefined));
  }, [settled, error, debouncedQ, parts]);
  const own = pinned?.q === debouncedQ ? pinned.own : liveOwn;
  const view = useMemo(() => buildSearchView(debouncedQ, parts ?? EMPTY_SEARCH_PARTS, own), [debouncedQ, parts, own]);
  const data = view.tracks;
  const hasResults = view.rows.length > 0;

  // Surface the rate-limit 429 quietly instead of a blank result set.
  const rateLimited = statusOf(error) === 429;
  // Any other failure (YouTube Music down, the host unreachable) is said as
  // such: an empty list read as "No tracks", as if nothing matched.
  const searchFailed = !!error && !rateLimited && !hasResults;

  // Puts a search back at once, with no debounce: the box says `query` and
  // the results are that query's, from the cache when it still has them,
  // in the order they had (the pinned own matches).
  const restore = useCallback((query: string) => {
    const next = query.trim();
    setQ(query);
    setDebouncedQ(next);
    setRestoredQ(next);
    const kept = pinnedCache.get(normalizeForSearch(next));
    if (kept) setPinned({ q: next, own: kept });
  }, []);

  const onMicClick = () => {
    if (!voice.supported) {
      // Inside the apps a missing recognizer means a shell from before voice
      // search, never "use another browser".
      toast.message(micUnavailableMessage(detectShell(), isIosApp()));
      return;
    }
    voice.toggle();
  };

  // Playing a result also saves it to recent searches; everything else about
  // playback comes from useTrackActions. Stable across renders so lists
  // memoized around it (the overlay's results) only rebuild when the data
  // behind it actually changes, not on every keystroke.
  const onPlay = useCallback(
    (track: Track, list?: Track[], context?: PlaybackContext | null) => {
      if (pinned?.q !== debouncedQ) {
        pinOwn(debouncedQ, own);
        setPinned({ q: debouncedQ, own });
      }
      addRecentTrack.mutate(track);
      trackActions.onPlay(track, list, context);
    },
    // The narrow deps are the point: mutate (stable in TanStack Query) and
    // the player's playTrack, not the objects that hold them, which are
    // rebuilt every render and would rebuild this (and every list memoized
    // around it) with them.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above: the member expressions are the stable deps
    [pinned, debouncedQ, own, addRecentTrack.mutate, trackActions.onPlay],
  );

  return {
    q,
    setQ,
    restore,
    debouncedQ,
    isOnline,
    trackActions,
    recentTracks,
    removeRecentTrack,
    clearRecentTracks,
    voice,
    onMicClick,
    data,
    view,
    hasResults,
    isFetching,
    rateLimited,
    searchFailed,
    onPlay,
  };
}
