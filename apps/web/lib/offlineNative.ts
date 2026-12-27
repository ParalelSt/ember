'use client';

import { useSyncExternalStore } from 'react';
import { opfsWritable } from '@/lib/opfs';
import { useOfflineStore } from '@/stores/useOfflineStore';
import type { Track } from '@/types/track';
import type { SavedSong } from '@/lib/saveFile/types';

export interface PinStatus {
  id: string;
  name: string;
  total: number;
  done: number;
  failed: number;
  downloading: boolean;
  /** Track ids belonging to this pin, including pending files. */
  trackIds: string[];
  /** Why this pin's first permanent failure happened, so the UI can say what
   *  to do about it: 'auth', 'storage' or 'http'. Null when nothing failed,
   *  absent on older native builds. */
  failedReason?: string | null;
}
export interface NativeStatus {
  pins: PinStatus[];
  trackFiles: Record<string, string>;
  /** trackId -> absolute local art path, for tracks whose download has one.
   *  Absent on older native builds: always default to {} when reading it. */
  artFiles?: Record<string, string>;
  totalBytes: number;
  progress?: { id: string; done: number; total: number; title: string };
  /** Songs saved as files ("Save song file"). Their pin (`saved`) is not
   *  in `pins`; their app copies are in `trackFiles`. Absent on builds
   *  before it. */
  saved?: SavedSong[];
}

/** One native diagnostic (see android NativeLog.kt), forwarded into the client
 *  logger so Kotlin-side failures reach the bug report. */
export interface NativeLogEvent {
  level: 'error' | 'warn' | 'info';
  /** 'offline' | 'player' | 'service'; the web side prefixes it with 'native:'. */
  category: string;
  message: string;
  data?: unknown;
  /** Milliseconds since epoch, from the device clock. */
  ts?: number;
}

/** What an app's Save window came to: `cancelled` when the user closed it. */
export interface SaveAsReply {
  cancelled?: boolean;
  /** The name the file got. */
  name?: string | null;
}

interface EmberOfflinePlugin {
  addListener(event: 'offline', cb: (s: NativeStatus) => void): unknown;
  addListener(event: 'nativeLog', cb: (e: NativeLogEvent) => void): unknown;
  status(): Promise<NativeStatus>;
  /** The stored track JSON of one pin, in pin order (the songs as they were
   *  pinned). Rejects for an unknown pin. Absent on builds before 0.4.x's
   *  offline library: treat a missing method as no songs. */
  tracks?(o: { id: string }): Promise<{ tracks: unknown[] }>;
  pin(o: { id: string; name: string; tracks: Track[] }): Promise<NativeStatus>;
  unpin(o: { id: string }): Promise<NativeStatus>;
  cancel(o: { id: string }): Promise<NativeStatus>;
  clearAll(): Promise<NativeStatus>;
  /** Re-queues only the failed tracks of a pin; resolves with the fresh status. */
  retry(o: { id: string }): Promise<NativeStatus>;
  /** "Save song file": keeps the song for Ember (pin `saved`) and puts a
   *  tagged copy, fetched from `fileUrl`, in Music/Ember as `fileName` plus
   *  the extension its type says. Absent before saved song files. */
  save?(o: { track: Track; fileUrl: string; fileName: string }): Promise<NativeStatus>;
  /** "Download file": asks where to save in the system's own window, then
   *  puts the tagged file there. `mime` is the type the host said it has.
   *  Nothing is kept for Ember. Absent before it. */
  saveAs?(o: { track: Track; fileUrl: string; fileName: string; mime?: string }): Promise<SaveAsReply>;
  /** Stops keeping a saved song; `deleteFile` also deletes its copy in
   *  Music/Ember. */
  removeSaved?(o: { id: string; deleteFile: boolean }): Promise<NativeStatus>;
  /** Tries a failed save again. */
  retrySaved?(o: { id: string }): Promise<NativeStatus>;
}
type Cap = { Plugins?: { EmberOffline?: EmberOfflinePlugin }; convertFileSrc?: (p: string) => string };
const cap = (): Cap | null => (typeof window === 'undefined' ? null : ((window as unknown as { Capacitor?: Cap }).Capacitor ?? null));
const plugin = (): EmberOfflinePlugin | null => cap()?.Plugins?.EmberOffline ?? null;

export const nativeOfflinePresent = (): boolean => plugin() !== null;
export const nativeStatus = () => plugin()!.status();
/** A pin's songs as the app stored them (raw JSON, see lib/offline/toTrack).
 *  Empty when the app has no such method or no such pin. */
export async function nativeTracks(id: string): Promise<unknown[]> {
  const p = plugin();
  if (typeof p?.tracks !== 'function') return [];
  try {
    const out = await p.tracks({ id });
    return Array.isArray(out?.tracks) ? out.tracks : [];
  } catch {
    return [];
  }
}
export const nativePin = (id: string, name: string, tracks: Track[]) => plugin()!.pin({ id, name, tracks });
export const nativeUnpin = (id: string) => plugin()!.unpin({ id });
export const nativeCancel = (id: string) => plugin()!.cancel({ id });
export const nativeClearAll = () => plugin()!.clearAll();
export const nativeRetry = (id: string) => plugin()!.retry({ id });
/** Whether this Android app can save song files (an APK from before it
 *  cannot, and a WebView offers no plain download either). */
export const nativeCanSave = (): boolean => typeof plugin()?.save === 'function';
export const nativeSave = (track: Track, fileUrl: string, fileName: string) => plugin()!.save!({ track, fileUrl, fileName });
/** Whether this Android app can save a file where the user picks. */
export const nativeCanSaveAs = (): boolean => typeof plugin()?.saveAs === 'function';
export const nativeSaveAs = (track: Track, fileUrl: string, fileName: string, mime?: string) =>
  plugin()!.saveAs!({ track, fileUrl, fileName, mime });
export const nativeRemoveSaved = (id: string, deleteFile: boolean) => plugin()!.removeSaved!({ id, deleteFile });
export const nativeRetrySaved = (id: string) => plugin()!.retrySaved!({ id });
export function subscribeNative(cb: (s: NativeStatus) => void): void { plugin()?.addListener('offline', cb); }
/** Native diagnostics. Subscribing is also what drains the events the plugin
 *  buffered before this page existed, so call it once, early. */
export function subscribeNativeLogEvents(cb: (e: NativeLogEvent) => void): boolean {
  const p = plugin();
  if (!p) return false;
  p.addListener('nativeLog', cb);
  return true;
}

/** `window.Capacitor` never exists during SSR, so `nativeOfflinePresent()`
 *  called straight in JSX renders false on the server and (on Android) true
 *  on the client: a hydration mismatch. `useSyncExternalStore`'s dedicated
 *  server-snapshot argument is the React-approved way to read a value that
 *  legitimately differs between server and client: it renders the server
 *  value first and only then re-reads a client snapshot. Nothing here can
 *  actually change after mount (the plugin doesn't come or go at runtime),
 *  so the subscribe function never has anything to report. */
const noopSubscribe = () => () => {};
const serverSnapshot = () => false;

export function useNativeOfflinePresent(): boolean {
  return useSyncExternalStore(noopSubscribe, nativeOfflinePresent, serverSnapshot);
}

/** Whether the offline-download UI should render at all: the native plugin
 *  (Android), or plain browser storage (OPFS) where the page can write to it
 *  (not Safari before 26, see opfsWritable). */
export function useOfflineDownloadAllowed(): boolean {
  return useSyncExternalStore(
    noopSubscribe,
    () => nativeOfflinePresent() || opfsWritable(),
    serverSnapshot,
  );
}

/** The URL the <audio> element can play a downloaded file from, or null.
 *  Capacitor serves app files under a special path on the app's own origin. */
export function localSrcFor(track: Track, trackFiles: Record<string, string>): string | null {
  const path = trackFiles[track.id];
  const convert = cap()?.convertFileSrc;
  return path && convert ? convert(path) : null;
}

/** Same idea as `localSrcFor`, for artwork: the URL a downloaded track's local
 *  art file can be shown from, or null when there isn't one. */
export function localArtFor(track: Track, artFiles: Record<string, string>): string | null {
  const path = artFiles[track.id];
  const convert = cap()?.convertFileSrc;
  return path && convert ? convert(path) : null;
}

/** Local art when the current track has a downloaded copy with art, else its
 *  own artworkUrl. One helper so the player bar, the full-screen Now Playing
 *  view and the lock screen all agree on which image to show offline. */
export function useTrackArtSrc(track: Track | null | undefined): string | null {
  const artFiles = useOfflineStore((s) => s.artFiles);
  if (!track) return null;
  return localArtFor(track, artFiles) ?? track.artworkUrl ?? null;
}
