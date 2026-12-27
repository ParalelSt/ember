'use client';

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { NativeStatus, PinStatus } from '@/lib/offlineNative';
import type { SavedSong } from '@/lib/saveFile/types';

export interface InFlight {
  current: number;
  total: number;
  trackTitle: string;
  stopping?: boolean;
}

interface OfflineState {
  /** Playlist IDs (or LIKED_PIN) with a complete download: OPFS on the web,
   *  or a native pin whose done count equals its total. */
  downloaded: string[];
  /** A missing mode means the whole collection, including older pins. */
  pinModes: Record<string, 'all' | 'some'>;
  setPinMode: (id: string, mode?: 'all' | 'some') => void;
  /** In-flight downloads keyed by playlist id, ephemeral. */
  inFlight: Record<string, InFlight>;
  /** Sum of bytes across all downloaded playlists. */
  totalBytes: number;
  /** True once boot hydration (OPFS meta.json, or the native plugin's first
   *  status()) has finished. */
  hydrated: boolean;
  /** Native pins as last reported by the EmberOffline plugin. Empty on web. */
  pins: PinStatus[];
  /** trackId -> absolute local file path, as reported by the native plugin. */
  trackFiles: Record<string, string>;
  /** trackId -> absolute local art path, for downloads that have one. */
  artFiles: Record<string, string>;
  /** trackId -> blob: URL of a browser-storage (OPFS) download, rebuilt at
   *  boot by lib/offline. Not persisted: a blob: URL dies with the page. */
  webFiles: Record<string, string>;
  /** Songs kept as plain files on this device ("Save song file",
   *  lib/saveFile). Android: from the plugin's status. Desktop: from the
   *  shell's `saved_list`, and their paths are this store's `trackFiles`
   *  too, so every "has a copy here" check counts them. */
  saved: SavedSong[];
  /** True once this device answered whether it can save song files (the
   *  desktop app's `saved_list`); an older desktop build never does. */
  savedReady: boolean;
  /** True once the desktop app answered that it can open a Save window
   *  ("Download file", lib/saveFile hydrateSaveAs); an older build never
   *  does. */
  saveAsReady: boolean;

  setHydration: (input: { downloaded: string[]; totalBytes: number }) => void;
  markStopping: (id: string) => void;
  beginDownload: (playlistId: string, total: number) => void;
  updateProgress: (playlistId: string, current: number, trackTitle: string) => void;
  finishDownload: (playlistId: string, bytesAdded: number) => void;
  failDownload: (playlistId: string) => void;
  removeDownload: (playlistId: string, bytesRemoved: number) => void;
  /** Replaces the native slice wholesale from a plugin status/event, and
   *  derives `downloaded` + `inFlight` from the pins so playlist/Liked pages
   *  don't need their own bookkeeping for the native path. */
  setNativeStatus: (s: NativeStatus) => void;
  /** Forget one downloaded file after it turned out to be unplayable, so the
   *  player streams it instead of retrying a dead path on every play. The
   *  native store still owns the file; the next status() event is the truth. */
  dropTrackFile: (trackId: string) => void;
  setWebFiles: (files: Record<string, string>) => void;
  /** Desktop: the saved songs, and their files as `trackFiles`. */
  setDesktopSaved: (saved: SavedSong[]) => void;
}

/** Persisted slice: downloaded ids, modes, bytes and native file data. Keeps the UI from
 *  blinking "not downloaded" while OPFS is being inspected at cold start.
 *  inFlight is ephemeral on purpose. */
export const useOfflineStore = create<OfflineState>()(
  persist(
    (set) => ({
      downloaded: [],
      pinModes: {},
      setPinMode: (id, mode) => set((s) => {
        const pinModes = { ...s.pinModes };
        if (mode === undefined) delete pinModes[id];
        else pinModes[id] = mode;
        return { pinModes };
      }),
      inFlight: {},
      totalBytes: 0,
      hydrated: false,
      pins: [],
      trackFiles: {},
      artFiles: {},
      webFiles: {},
      saved: [],
      savedReady: false,
      saveAsReady: false,

      setHydration: ({ downloaded, totalBytes }) =>
        set({ downloaded, totalBytes, hydrated: true }),

      setNativeStatus: (s) =>
        set({
          pins: s.pins,
          trackFiles: s.trackFiles,
          // Absent on older native builds: default to {} rather than undefined
          // so every reader can index it without an extra null check.
          artFiles: s.artFiles ?? {},
          // Absent on builds before saved song files.
          saved: s.saved ?? [],
          savedReady: true,
          totalBytes: s.totalBytes,
          hydrated: true,
          downloaded: s.pins.filter((p) => p.total > 0 && p.done === p.total).map((p) => p.id),
          inFlight: Object.fromEntries(
            s.pins
              .filter((p) => p.downloading || (p.done < p.total && p.failed === 0))
              .map((p) => [p.id, { current: p.done, total: p.total, trackTitle: s.progress?.id === p.id ? s.progress.title : '' }]),
          ),
        }),

      markStopping: (id) =>
        set((s) => s.inFlight[id] ? {
          inFlight: { ...s.inFlight, [id]: { ...s.inFlight[id], stopping: true } },
        } : s),

      beginDownload: (playlistId, total) =>
        set((s) => ({
          inFlight: { ...s.inFlight, [playlistId]: { current: 0, total, trackTitle: '' } },
        })),

      updateProgress: (playlistId, current, trackTitle) =>
        set((s) => {
          const prev = s.inFlight[playlistId];
          if (!prev) return s;
          return {
            inFlight: { ...s.inFlight, [playlistId]: { ...prev, current, trackTitle } },
          };
        }),

      finishDownload: (playlistId, bytesAdded) =>
        set((s) => {
          const { [playlistId]: _drop, ...rest } = s.inFlight;
          void _drop;
          return {
            inFlight: rest,
            downloaded: s.downloaded.includes(playlistId)
              ? s.downloaded
              : [...s.downloaded, playlistId],
            // An update replacing a bigger copy adds a negative amount.
            totalBytes: Math.max(0, s.totalBytes + bytesAdded),
          };
        }),

      failDownload: (playlistId) =>
        set((s) => {
          const { [playlistId]: _drop, ...rest } = s.inFlight;
          void _drop;
          return { inFlight: rest };
        }),

      dropTrackFile: (trackId) =>
        set((s) => {
          if (!(trackId in s.trackFiles) && !(trackId in s.webFiles)) return s;
          const { [trackId]: _drop, ...rest } = s.trackFiles;
          const { [trackId]: _dropWeb, ...restWeb } = s.webFiles;
          void _drop;
          void _dropWeb;
          return { trackFiles: rest, webFiles: restWeb };
        }),

      setWebFiles: (webFiles) => set({ webFiles }),

      setDesktopSaved: (saved) =>
        set({
          saved,
          savedReady: true,
          trackFiles: Object.fromEntries(saved.filter((x) => x.state === 'saved' && x.path).map((x) => [x.id, x.path!])),
        }),

      removeDownload: (playlistId, bytesRemoved) =>
        set((s) => ({
          downloaded: s.downloaded.filter((id) => id !== playlistId),
          totalBytes: Math.max(0, s.totalBytes - bytesRemoved),
        })),
    }),
    {
      name: 'ember.offline.v1',
      partialize: (s) => ({
        downloaded: s.downloaded,
        pinModes: s.pinModes,
        totalBytes: s.totalBytes,
        pins: s.pins,
        trackFiles: s.trackFiles,
        artFiles: s.artFiles,
        saved: s.saved,
      }),
    },
  ),
);
