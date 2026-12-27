'use client';

import { useMemo } from 'react';
import { toast } from 'sonner';
import { useAuth } from '@/components/providers/AuthProvider';
import { useExecuteToggleLike, useQueryLikeIds } from '@/hooks/useLibrary';
import { canonicalId } from '@/lib/trackIdentity';
import { isOnlineNow } from '@/stores/useConnectivity';
import type { Track } from '@/types/track';

const NO_IDS: string[] = [];

export const OFFLINE_LIKE_MESSAGE = "You're offline. Likes need a connection.";

export interface LikeRule {
  /** Canonical ids (canonicalId) of the liked list. A track is "liked" only
   *  when its own exact id is in here, never because a look-alike (another
   *  upload, a "(Slowed)" cut) is. Test with `likedIds.has(canonicalId(id))`.
   *  Lists need the whole set at once. */
  likedIds: Set<string>;
  /** This track as it is liked (with the liked row's own id, however this
   *  copy spells it), or null. */
  likedEntry: (track: Track | null | undefined) => Track | null;
  /** Like exactly this track, or unlike exactly this track. */
  toggle: (track: Track | null | undefined) => void;
}

/** The like rule, in one place: a heart is lit only for the exact track id
 *  that was liked. A different id is a different song as far as likes go,
 *  whatever its title and artist say. `useLikeToggle` (one track) and
 *  `useTrackActions` (a list) are both built on it. */
export function useLikeRule(): LikeRule {
  const { user } = useAuth();
  // The ids alone: the hearts never wait for (or re-render with) the whole
  // liked list.
  const { data: liked = NO_IDS } = useQueryLikeIds();
  const toggleLike = useExecuteToggleLike();

  // Canonical id to the liked row's own id.
  const rowIds = useMemo(() => new Map(liked.map((id) => [canonicalId(id), id])), [liked]);
  const likedIds = useMemo(() => new Set(rowIds.keys()), [rowIds]);

  const likedEntry = (track: Track | null | undefined) => {
    if (!track) return null;
    const hit = rowIds.get(canonicalId(track.id));
    if (hit === undefined) return null;
    // The liked row's own id, so an unlike removes exactly that row even
    // when this copy of the track spells its id another way.
    return hit === track.id ? track : { ...track, id: hit };
  };

  const toggle = (track: Track | null | undefined) => {
    if (!track) return;
    if (!user) {
      toast.message('Sign in to like tracks', { description: 'Liking saves songs to your library.' });
      return;
    }
    // Offline the heart cannot reach the server: said once, nothing queued
    // (the mutation would be refused anyway, see QueryProvider).
    if (!isOnlineNow()) {
      toast.message(OFFLINE_LIKE_MESSAGE, { id: 'offline-like' });
      return;
    }
    // Only an entry with this very id counts, so liking a variant adds that
    // track and unliking it never removes a different one.
    const existing = likedEntry(track);
    toggleLike.mutate({ track: existing ?? track, wasLiked: !!existing });
  };

  return { likedIds, likedEntry, toggle };
}

/** The like state of a single track plus its toggle, for the player bar, the
 *  full-screen view and anywhere else showing one heart. */
export function useLikeToggle(track: Track | null | undefined): { liked: boolean; toggle: () => void } {
  const { likedEntry, toggle } = useLikeRule();
  return {
    liked: !!likedEntry(track),
    toggle: () => toggle(track),
  };
}
