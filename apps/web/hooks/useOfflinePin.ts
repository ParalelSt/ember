'use client';

import { useEffect, useState } from 'react';
import { sortTracks } from '@/lib/playlistCopy';
import { toast } from 'sonner';
import type { CollectionDownload } from '@/components/library/DownloadProgress';
import { pinIdFor, type CollectionRef } from '@/lib/collections';
import { cancelDownload, downloadPlaylist, isStale, pinList, playableFor, removeDownload, type DownloadResult } from '@/lib/offline';
import { nativeOfflinePresent, useNativeOfflinePresent, useOfflineDownloadAllowed } from '@/lib/offlineNative';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { useOnline } from '@/lib/useOnline';
import type { Track } from '@/types/track';

function pinTracks(tracks: Track[], limit?: number) {
  return limit === undefined ? tracks : sortTracks(tracks, { key: 'added', dir: 'desc' }).slice(0, limit);
}

/** Offline pin state and actions for one collection, shaped as
 *  CollectionDownload (or null when offline downloads aren't available
 *  here). System lists (Liked, Recent, Uploads) can only be pinned through
 *  the native plugin; a playlist can also fall back to browser storage. */
export function useOfflinePin(ref: CollectionRef, name: string, tracks: Track[]): CollectionDownload | null {
  const isOnline = useOnline();
  // Read through useSyncExternalStore so the server render and the first
  // client paint agree (the button would otherwise flicker in on hydration).
  const nativePresent = useNativeOfflinePresent();
  const browserAllowed = useOfflineDownloadAllowed();
  const available = ref.kind === 'playlist' ? browserAllowed : nativePresent;
  const id = pinIdFor(ref);
  const downloaded = useOfflineStore((s) => s.downloaded.includes(id));
  const inFlight = useOfflineStore((s) => s.inFlight[id]);
  const limit = useOfflineStore((s) => s.pinLimits[id]);
  const [stale, setStale] = useState(false);

  // Compared against what a pin actually holds: `downloadPlaylist`/`pinList`
  // skip unavailable tracks, so comparing against every track id would
  // report a healthy pin as permanently stale.
  useEffect(() => {
    if (!downloaded || !isOnline || !tracks.length) return;
    let cancelled = false;
    isStale(id, playableFor(pinTracks(tracks, limit)).map((t) => t.id))
      .then((s) => { if (!cancelled) setStale(s); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [downloaded, isOnline, id, tracks, limit]);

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

  const save = async (songs: Track[], chosen?: number) => {
    setSummary(undefined);
    const result = ref.kind === 'playlist'
      ? await downloadPlaylist({ id: ref.id, name, created_at: '', artwork_url: null }, songs)
      : await pinList(id, name, songs).then(() => null);
    useOfflineStore.getState().setPinLimit(id, chosen);
    if (result) {
      setSummary({ id, ...result });
    } else {
      // A native pin can already be complete when all files are cached.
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

  const onDownload = async (chosen?: number) => {
    try {
      const songs = pinTracks(tracks, chosen);
      const result = await save(songs, chosen);
      const skipped = songs.length - playableFor(songs).length;
      const note = (skipped > 0 ? `, ${skipped} unavailable skipped` : '') + failedNote(result);
      // Native pin() resolves as soon as the pin is recorded, before a
      // single byte lands, so promising "Downloaded" there is a lie.
      toast.success(`${nativeOfflinePresent() ? `Downloading "${name}"` : `Downloaded "${name}"`}${note}`);
    } catch (e) {
      if ((e as Error).name !== 'AbortError') {
        toast.error(`Couldn't download "${name}", please try again.`);
      }
    }
  };

  const onUpdate = async () => {
    try {
      const result = await save(pinTracks(tracks, limit), limit);
      // Tracks that failed are still missing from the offline copy.
      setStale(!!result?.failed);
      toast.success(`Updated "${name}"${failedNote(result)}`);
    } catch (e) {
      if ((e as Error).name !== 'AbortError') {
        toast.error(`Couldn't download "${name}", please try again.`);
      }
    }
  };

  const onRemove = async () => {
    try {
      await removeDownload(id);
      useOfflineStore.getState().setPinLimit(id);
      setStale(false);
      setSummary(undefined);
      toast.success(`Removed offline copy of "${name}"`);
    } catch {
      toast.error(`Couldn't remove that, please try again.`);
    }
  };

  if (!available) return null;

  return {
    state: inFlight ? 'downloading' : downloaded ? (stale ? 'stale' : 'downloaded') : 'idle',
    progress: inFlight ? { current: inFlight.current, total: inFlight.total } : undefined,
    summary: summary?.id === id ? summary : undefined,
    disabled: tracks.length === 0,
    native: nativePresent,
    onDownload,
    onCancel: () => cancelDownload(id),
    onRemove,
    onUpdate,
  };
}
