'use client';

/** The desktop app's saved song files (apps/desktop/src-tauri/src/saved.rs):
 *  one file per song in the Music folder (`Music/Ember`), an index in the
 *  app's data folder, and the engine plays the file from then on, with or
 *  without a connection.
 *
 *  An older desktop build has no `saved_*` commands: the ACL refuses them,
 *  or the bridge never answers. `list()` then rejects and the song menu
 *  offers nothing. The same goes for "Download file" (src/save_as.rs) and
 *  `can_save_as`. */

import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { apiUrl } from '@/lib/api';
import type { SaveAsReply } from '@/lib/offlineNative';
import { sessionCookie, toAbsolute } from '@/lib/playback/tauriBackend';
import type { Track } from '@/types/track';
import { songFileStem, songFileUrl } from './fileName';
import type { SavedSong } from './types';

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

const LIST_TIMEOUT_MS = 3000;

/** What saved.rs answers per song (serde camelCase). */
interface RawSaved {
  trackId?: unknown;
  title?: unknown;
  artist?: unknown;
  fileName?: unknown;
  path?: unknown;
  folder?: unknown;
  bytes?: unknown;
  savedAtMs?: unknown;
  track?: unknown;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** One answer as a SavedSong; null for something this build cannot read. */
export function toSavedSong(raw: unknown): SavedSong | null {
  const r = raw as RawSaved | null;
  if (!r || typeof r.trackId !== 'string' || typeof r.path !== 'string') return null;
  const track = r.track && typeof r.track === 'object' && typeof (r.track as Track).id === 'string' ? (r.track as Track) : null;
  return {
    id: r.trackId,
    title: str(r.title) || track?.title || '',
    artist: str(r.artist) || track?.artist || '',
    fileName: str(r.fileName),
    location: str(r.folder),
    path: r.path,
    bytes: typeof r.bytes === 'number' && r.bytes >= 0 ? r.bytes : 0,
    state: 'saved',
    reason: null,
    savedAt: typeof r.savedAtMs === 'number' ? r.savedAtMs : 0,
    track,
  };
}

export interface DesktopSaved {
  list(): Promise<SavedSong[]>;
  save(track: Track): Promise<SavedSong>;
  /** Whether this build has saveAs. Rejects, or never answers, on an older one. */
  canSaveAs(): Promise<boolean>;
  /** Asks where to save in the system's window, then puts the file there. */
  saveAs(track: Track, mime?: string): Promise<SaveAsReply>;
  remove(trackId: string, deleteFile: boolean): Promise<void>;
  /** Opens the folder in Finder, Explorer or the file manager. */
  showFolder(): Promise<void>;
}

export function createDesktopSaved(invoke: Invoke = tauriInvoke as Invoke): DesktopSaved {
  return {
    async list() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const raw = await Promise.race([
        invoke<unknown>('saved_list'),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('the desktop app did not answer')), LIST_TIMEOUT_MS);
        }),
      ]).finally(() => clearTimeout(timer));
      return Array.isArray(raw) ? raw.flatMap((r) => toSavedSong(r) ?? []) : [];
    },
    async save(track) {
      const raw = await invoke<unknown>('saved_save', {
        trackId: track.id,
        // The engine fetches outside the webview: an absolute URL, and the
        // session cookie (the shell only sends it to the Ember server).
        url: toAbsolute(apiUrl(songFileUrl(track))),
        stem: songFileStem(track),
        track,
        cookie: sessionCookie(),
      });
      const song = toSavedSong(raw);
      if (!song) throw new Error('The desktop app gave no file back');
      return song;
    },
    async canSaveAs() {
      return (await invoke<unknown>('can_save_as')) === true;
    },
    async saveAs(track, mime) {
      return invoke<SaveAsReply>('save_as', {
        url: toAbsolute(apiUrl(songFileUrl(track))),
        stem: songFileStem(track),
        mime,
        cookie: sessionCookie(),
      });
    },
    async remove(trackId, deleteFile) {
      await invoke('saved_remove', { trackId, deleteFile });
    },
    async showFolder() {
      await invoke('saved_show_folder');
    },
  };
}

export const desktopSaved = createDesktopSaved();
