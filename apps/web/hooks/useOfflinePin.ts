'use client';

import { useEffect, useMemo, useState } from 'react';
import { sortTracks } from '@/lib/playlistCopy';
import { toast } from 'sonner';
import type { CollectionDownload } from '@/components/library/DownloadButton';
import { pinIdFor, type CollectionRef } from '@/lib/collections';
import { cancelDownload, downloadPlaylist, pinList, playableFor, removeDownload, type DownloadResult } from '@/lib/offline';
import { nativeOfflinePresent, useNativeOfflinePresent, useOfflineDownloadAllowed } from '@/lib/offlineNative';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { offlineSource } from '@/lib/offline/source';
import type { Track } from '@/types/track';

/** Offline pin state and actions for one collection, shaped as
 *  CollectionDownload (or null when offline downloads aren't available
 *  here). System lists (Liked, Recent, Uploads) can only be pinned through
 *  the native plugin; a playlist can also fall back to browser storage. */
export function useOfflinePin(ref: CollectionRef, name: string, tracks: Track[]): (CollectionDownload & { onUpdate: () => void }) | null {
  // Read through useSyncExternalStore so the server render and the first
  // client paint agree (the button would otherwise flicker in on hydration).
  const nativePresent = useNativeOfflinePresent();
  const browserAllowed = useOfflineDownloadAllowed();
  const available = ref.kind === 'playlist' ? browserAllowed : nativePresent;
  const id = pinIdFor(ref);
  const downloaded = useOfflineStore((s) => s.downloaded.includes(id));
  const inFlight = useOfflineStore((s) => s.inFlight[id]);
  const running = !!inFlight;
  const pin = useOfflineStore((s) => s.pins.find(p => p.id === id));
  const files = useOfflineStore((s) => nativePresent ? s.trackFiles : s.webFiles);
  const [browserPin, setBrowserPin] = useState<{ id: string; songs: Track[] }>();
  useEffect(() => {
    if (nativePresent || !downloaded || running) return;
    let cancelled = false;
    void offlineSource().tracks(id).then(songs => {
      if (!cancelled) setBrowserPin({ id, songs });
    });
    return () => { cancelled = true; };
  }, [nativePresent, downloaded, id, running, files]);

  const playable = useMemo(() => playableFor(tracks), [tracks]);
  const newest = useMemo(() => sortTracks(playable, { key: 'added', dir: 'desc' }), [playable]);
  const browserSongs = downloaded && browserPin?.id === id ? browserPin.songs : [];
  const held = nativePresent ? pin?.trackIds ?? [] : browserSongs.map(t => t.id);
  const saved = new Set(held.filter(key => files[key]));
  const complete = playable.length > 0 && playable.every(t => saved.has(t.id));

  const [summary, setSummary] = useState<DownloadResult & { id: string }>();

  // Only a transition observed on this page counts. Hydrating an old pin
  // has no preceding in-flight state.
  useEffect(() => {
    if (!nativePresent) return;
    return useOfflineStore.subscribe((next, prev) => {
      if (!prev.inFlight[id] || next.inFlight[id]) return;
      const pin = next.pins.find((p) => p.id === id);
      if (pin && pin.total && pin.done + pin.failed === pin.total) {
        setSummary({ id, saved: pin.done, failed: pin.failed });
      }
    });
  }, [id, nativePresent]);

  const save = async (songs: Track[], mode: 'all' | 'some') => {
    setSummary(undefined);
    const result = ref.kind === 'playlist'
      ? await downloadPlaylist({ id: ref.id, name, created_at: '', artwork_url: null }, songs)
      : await pinList(id, name, songs).then(() => null);
    useOfflineStore.getState().setPinMode(id, mode);
    if (result) {
      setSummary({ id, ...result });
    } else {
      // A native pin can already be complete when all files are cached.
      const running = !!inFlight;
  const pin = useOfflineStore.getState().pins.find((p) => p.id === id);
      if (pin && pin.total && pin.done === pin.total) {
        setSummary({ id, saved: pin.done, failed: 0 });
      }
    }
    return result;
  };

  /** ", 3 of 40 couldn't be saved": the tracks a browser-storage download
   *  skipped because they failed. Empty when nothing did. */
  const failedNote = (r: DownloadResult | null) =>
    r?.failed ? `, ${r.failed} of ${r.saved + r.failed} couldn't be saved` : '';

  const onDownload = async (choice?: Track[]) => {
    try {
      // Preserve even songs that have since left the live collection.
      const known = new Map([...browserSongs, ...playable].map(t => [t.id, t]));
      if (nativePresent && held.some(key => !known.has(key))) {
        for (const t of await offlineSource().tracks(id)) known.set(t.id, t);
      }
      const union = new Map<string, Track>();
      for (const key of held) {
        const song = known.get(key);
        if (!song) throw new Error('Missing pinned track');
        union.set(key, song);
      }
      for (const song of choice ?? playable) union.set(song.id, song);
      const result = await save([...union.values()], choice ? 'some' : 'all');
      const note = failedNote(result);
      // On the phone the bottom download pill already shows the progress
      // and the result; a toast would say the same thing twice.
      if (!nativeOfflinePresent()) toast.success(`Downloaded "${name}"${note}`);
    } catch (e) {
      if ((e as Error).name !== 'AbortError') {
        toast.error(`Couldn't download "${name}", please try again.`);
      }
    }
  };

  const onRemove = async () => {
    try {
      await removeDownload(id);
      setBrowserPin(undefined);
      setSummary(undefined);
      toast.success(`Removed offline copy of "${name}"`);
    } catch {
      toast.error(`Couldn't remove that, please try again.`);
    }
  };

  if (!available) return null;

  return {
    state: inFlight ? 'downloading' : complete ? 'downloaded' : 'idle',
    newest,
    saved,
    files,
    progress: inFlight ? { current: inFlight.current, total: inFlight.total } : undefined,
    summary: summary?.id === id ? summary : undefined,
    disabled: (!playable.length && !saved.size) || (!nativePresent && downloaded && browserPin?.id !== id),
    native: nativePresent,
    onDownload,
    // Classic pages still require this callback in their button contract.
    onUpdate: () => onDownload(),
    onCancel: () => {
      useOfflineStore.getState().markStopping(id);
      cancelDownload(id);
    },
    onRemove,
  };
}
