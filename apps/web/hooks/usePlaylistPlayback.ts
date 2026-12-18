'use client';

import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { usePlayer } from '@/components/player/PlayerProvider';
import { usePlayerStore } from '@/stores/usePlayerStore';
import { sameContext } from '@/lib/collections';
import { shuffleFresh } from '@/lib/shuffle';
import { api } from '@/lib/api';
import { PLAYLIST_CHUNK_SIZE } from '@/lib/playlistPaging';
import { QK } from '@/hooks/useLibrary';
import type { CollectionPlayback } from '@/hooks/useCollectionPlayback';
import type { PlaybackContext, Track } from '@/types/track';

export interface PlaylistPlayback extends CollectionPlayback {
  /** Play from this song with the whole playlist queued behind it (a row
   *  tapped on a page that holds only part of the list). */
  playFrom: (track: Track) => void;
}

const isQueued = (t: Track) => !!(t as Track & { queued?: boolean }).queued;

/** The latest start: a newer Play or Shuffle makes an older, still loading
 *  one stop touching the queue. */
let latestRun = 0;

/** Play, Shuffle and tapping a song for a playlist whose page holds only
 *  part of it. The id index (every song's id, in order) says what the queue
 *  is; the song to start on loads first (from the page on screen when it is
 *  there), so music starts at once, and the rest load in the background in
 *  chunks. When they are all in, the queue is swapped for the full list
 *  around the song playing, which keeps playing, the way the player's own
 *  shuffle toggle re-deals a queue. */
export function usePlaylistPlayback(playlistId: string, loaded: Track[], context: PlaybackContext): PlaylistPlayback {
  const qc = useQueryClient();
  const { playTrack } = usePlayer();
  const shuffleOn = usePlayerStore((s) => s.shuffle);
  const active = usePlayerStore((s) => sameContext(s.context, context));
  const loadedRef = useRef(loaded);
  useEffect(() => {
    loadedRef.current = loaded;
  }, [loaded]);

  const chunk = async (n: number): Promise<Track[]> => {
    const data = await qc.fetchQuery({
      queryKey: QK.playlistPage(playlistId, n, PLAYLIST_CHUNK_SIZE),
      queryFn: () => api.getPlaylistPage(playlistId, n, PLAYLIST_CHUNK_SIZE),
      staleTime: 60_000,
    });
    return data.tracks;
  };

  const run = async (mode: 'play' | 'shuffle', fromId?: string) => {
    const me = ++latestRun;
    let rows: { id: string }[];
    try {
      rows = (await qc.fetchQuery({
        queryKey: QK.playlistIds(playlistId),
        queryFn: () => api.getPlaylistIds(playlistId),
        staleTime: 30_000,
      })).tracks;
    } catch {
      toast.error("Couldn't load this playlist right now");
      return;
    }
    if (me !== latestRun || !rows.length) return;

    const byId = new Map<string, Track>(loadedRef.current.map((t) => [t.id, t]));
    const original = rows.map((r) => r.id);
    const previous = usePlayerStore.getState().queue.map((s) => s.id);
    let order = original;
    // A tapped song plays on into the songs after it, as on any list.
    if (mode === 'shuffle') order = shuffleFresh(original.map((id) => ({ id })), previous).map((r) => r.id);
    const startId = fromId && original.includes(fromId) ? fromId : order[0];

    // The song to start on, before anything else.
    if (!byId.has(startId)) {
      const at = original.indexOf(startId);
      try {
        for (const t of await chunk(Math.floor(at / PLAYLIST_CHUNK_SIZE) + 1)) byId.set(t.id, t);
      } catch {
        toast.error("Couldn't load that song right now");
        return;
      }
      if (me !== latestRun) return;
    }
    const start = byId.get(startId);
    if (!start) return;

    const resolved = (ids: string[]) => ids.flatMap((id) => byId.get(id) ?? []);
    const first = mode === 'shuffle' ? [start, ...resolved(order.filter((id) => id !== startId))] : resolved(order);
    playTrack(start, first, context);
    // Playing it did not take (nothing in it can play): leave it there.
    if (usePlayerStore.getState().queue !== first) return;
    if (mode === 'shuffle') usePlayerStore.setState({ shuffle: true, orderBackup: resolved(original) });

    // The rest, a few chunks at a time.
    const chunks = Math.ceil(original.length / PLAYLIST_CHUNK_SIZE);
    const todo: number[] = [];
    for (let n = 1; n <= chunks; n++) {
      const ids = original.slice((n - 1) * PLAYLIST_CHUNK_SIZE, n * PLAYLIST_CHUNK_SIZE);
      if (ids.some((id) => !byId.has(id))) todo.push(n);
    }
    let next = 0;
    const worker = async () => {
      while (me === latestRun && next < todo.length) {
        const n = todo[next++];
        try {
          for (const t of await chunk(n)) byId.set(t.id, t);
        } catch {
          // A chunk that fails leaves its songs out of this queue.
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    if (me !== latestRun) return;

    const st = usePlayerStore.getState();
    if (!sameContext(st.context, context)) return;
    const playing = st.queue[st.index];
    if (!playing) return;
    // Shuffle may have been switched since the start: the queue follows
    // what it is now.
    const target = resolved(st.shuffle ? order : original);
    const at = target.findIndex((t) => t.id === playing.id);
    if (at < 0) return;
    // Songs added by hand and not played yet stay next.
    const handQueued = st.queue.filter((t, k) => k > st.index && isQueued(t));
    const queue = [...target.slice(0, at + 1), ...handQueued, ...target.slice(at + 1)];
    usePlayerStore.setState({
      queue,
      index: at,
      baseCount: target.length,
      orderBackup: st.shuffle ? resolved(original) : null,
    });
  };

  const play = () => void run('play');
  const playFrom = (track: Track) => void run('play', track.id);

  // Same as useCollectionPlayback: on this playlist the player's toggle
  // (its queue is the whole list once loaded); otherwise a shuffle play.
  const shuffle = () => {
    const st = usePlayerStore.getState();
    if (active && st.queue[st.index]) {
      st.toggleShuffle();
      return;
    }
    void run('shuffle');
  };

  return { play, shuffle, playFrom, shuffleOn, active };
}
