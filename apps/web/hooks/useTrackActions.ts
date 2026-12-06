'use client';

import { useCallback, useEffect, useMemo, useRef } from 'react';
import { usePlayer } from '@/components/player/PlayerProvider';
import { useLikeRule } from '@/hooks/useLikeToggle';
import { isUnavailable } from '@/lib/playback/queueNav';
import { localArtFor } from '@/lib/offlineNative';
import { useOfflineStore } from '@/stores/useOfflineStore';
import type { TrackActions } from '@/components/track/TrackList';
import type { Track } from '@/types/track';

/** Everything a track list needs from the app: the player, the likes query
 *  and the like mutation, behind one object a page spreads into
 *  `<TrackList {...useTrackActions()} />`. The "1 like per song across
 *  variants" rule comes from `useLikeRule`, which the player bar's
 *  `useLikeToggle` shares.
 *
 *  The object is memoized: a list wrapped in React.memo (the search
 *  results are) must see the same actions across renders that only changed
 *  something else, or the memo never gets to skip a render. The like rule
 *  rebuilds its toggle closure every render, so the exposed `onLike` is a
 *  stable wrapper that reads the latest rule through a ref: same
 *  behaviour, stable identity. */
export function useTrackActions(): Required<TrackActions> {
  const { current, isPlaying, playTrack, toggle } = usePlayer();
  const { likedIds, toggle: onLike } = useLikeRule();
  const artFiles = useOfflineStore((s) => s.artFiles);

  const onLikeRef = useRef(onLike);
  useEffect(() => {
    onLikeRef.current = onLike;
  });
  const stableOnLike = useCallback((track: Track | null | undefined) => onLikeRef.current(track), []);

  const artworkSrcFor = useCallback(
    (track: Track) => localArtFor(track, artFiles) ?? track.artworkUrl ?? null,
    [artFiles],
  );

  const currentId = current?.id ?? null;
  return useMemo(
    () => ({
      currentId,
      isPlaying,
      likedIds,
      onPlay: playTrack,
      onToggle: toggle,
      onLike: stableOnLike,
      // The "is this track dead" rule, handed to the list as a predicate so
      // every page that spreads these actions greys the same rows.
      isUnavailable,
      // Downloaded tracks keep their art locally: prefer that so a row still
      // shows a thumbnail when offline (the remote artworkUrl won't load).
      artworkSrcFor,
    }),
    [currentId, isPlaying, likedIds, playTrack, toggle, stableOnLike, artworkSrcFor],
  );
}
