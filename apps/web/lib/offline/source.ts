'use client';

import { nativeOfflinePresent, nativeStatus, nativeTracks } from '@/lib/offlineNative';
import { readOfflineManifests } from '@/lib/offline';
import { entryToTrack, toTracks } from '@/lib/offline/toTrack';
import { useAutoCacheStore } from '@/stores/useAutoCacheStore';
import { useOfflineStore } from '@/stores/useOfflineStore';
import type { CollectionTrack } from '@/types/track';

/** One downloaded collection: a pin's id (a playlist id, or `liked`,
 *  `recent`, `uploads`), its name, and how much of it is on the device. */
export interface OfflineCollection {
  id: string;
  name: string;
  total: number;
  done: number;
  trackIds: string[];
}

/** What is on this device, for the pages to fall back on with no
 *  connection. One interface, two stores behind it: the Android app's
 *  downloads (EmberOffline) and browser storage (OPFS, lib/offline). */
export interface OfflineSource {
  collections(): Promise<OfflineCollection[]>;
  /** The songs of one collection as they were pinned, in pin order. Empty
   *  for a collection that is not downloaded. */
  tracks(pinId: string): Promise<CollectionTrack[]>;
  /** Whether this song has a downloaded copy the player can play here. */
  isLocal(trackId: string): boolean;
}

function isLocal(trackId: string): boolean {
  const { trackFiles, webFiles } = useOfflineStore.getState();
  return trackId in trackFiles || trackId in webFiles || useAutoCacheStore.getState().cachedIds.has(trackId);
}

export const nativeSource: OfflineSource = {
  async collections() {
    // A refused status() (a bridge hiccup): the pins last reported.
    const status = await nativeStatus().catch(() => null);
    return (status?.pins ?? useOfflineStore.getState().pins).map((p) => ({ id: p.id, name: p.name, total: p.total, done: p.done, trackIds: p.trackIds ?? [] }));
  },
  async tracks(pinId) {
    return toTracks(await nativeTracks(pinId));
  },
  isLocal,
};

export const browserSource: OfflineSource = {
  async collections() {
    const manifests = await readOfflineManifests().catch(() => []);
    return manifests.map((m) => ({
      id: m.playlistId,
      name: m.name,
      total: m.tracks.length,
      done: m.tracks.length,
      trackIds: m.tracks.map((t) => t.id),
    }));
  },
  async tracks(pinId) {
    const manifests = await readOfflineManifests().catch(() => []);
    const manifest = manifests.find((m) => m.playlistId === pinId);
    return (manifest?.tracks ?? []).flatMap((e) => entryToTrack(e) ?? []);
  },
  isLocal,
};

/** The source for this device: the Android app's when its plugin is there. */
export function offlineSource(): OfflineSource {
  return nativeOfflinePresent() ? nativeSource : browserSource;
}
