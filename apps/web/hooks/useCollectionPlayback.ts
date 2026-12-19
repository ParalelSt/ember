'use client';

import { toast } from 'sonner';
import { usePlayer } from '@/components/player/PlayerProvider';
import { usePlayerStore } from '@/stores/usePlayerStore';
import { sameContext } from '@/lib/collections';
import { shuffleFresh } from '@/lib/shuffle';
import type { PlaybackContext, Track } from '@/types/track';

export interface CollectionPlayback {
  play: () => void;
  shuffle: () => void;
  shuffleOn: boolean;
  active: boolean;
}

/** The latest Play or Shuffle that waits for its songs: a newer one makes
 *  an older one, still loading, stop short of the queue. */
let latestRun = 0;

/** Play and shuffle for a collection (playlist, Liked, Recent, Uploads).
 *  `active` is whether THIS collection is the one currently playing: it
 *  decides between the player's shuffle toggle and a fresh shuffle play, and
 *  drives the button's pressed styling (this collection playing, shuffle on).
 *  `loadAll`, when the page holds only part of the collection (Liked songs on
 *  its first pages): Play and Shuffle load every song first and play those,
 *  never just the part on screen. */
export function useCollectionPlayback(tracks: Track[], context: PlaybackContext, loadAll?: () => Promise<Track[]>): CollectionPlayback {
  const { playTrack } = usePlayer();
  const shuffleOn = usePlayerStore((s) => s.shuffle);
  const active = usePlayerStore((s) => sameContext(s.context, context));

  const withAll = (start: (all: Track[]) => void) => {
    if (!loadAll) {
      start(tracks);
      return;
    }
    const me = ++latestRun;
    loadAll().then(
      (all) => {
        if (me === latestRun) start(all);
      },
      () => {
        if (me === latestRun) toast.error("Couldn't load these songs right now");
      },
    );
  };

  const play = () =>
    withAll((all) => {
      if (all.length) playTrack(all[0], all, context);
    });

  // Works like the player's own shuffle buttons.
  // - This collection is playing: the player's toggle (shuffle on re-deals
  //   behind the song playing, which keeps playing; shuffle off puts the
  //   original order back around it).
  // - Otherwise: a shuffle play, a random order that starts on a random song.
  const shuffle = () => {
    const st = usePlayerStore.getState();
    if (active && st.queue[st.index]) {
      if (loadAll || tracks.length) st.toggleShuffle();
      return;
    }
    withAll((all) => {
      if (!all.length) return;
      const shuffled = shuffleFresh(all, usePlayerStore.getState().queue.map((s) => s.id));
      playTrack(shuffled[0], shuffled, context);
      // playTrack clears any previous shuffle snapshot, so record THIS
      // collection's original order right after, so shuffle-off can restore it.
      // Only when the list really is the queue now: with nothing in it that
      // can play, playTrack refuses it, and turning shuffle on then would
      // reorder the queue still playing by this list on shuffle-off.
      if (usePlayerStore.getState().queue !== shuffled) return;
      usePlayerStore.setState({ shuffle: true, orderBackup: all });
    });
  };

  return { play, shuffle, shuffleOn, active };
}
