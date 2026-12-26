'use client';

/** "Save song file": a song kept as a plain audio file on the device
 *  (docs/APPS.md "Saved song files"). One entry point per platform:
 *
 *  - Android app: the EmberOffline plugin keeps the song for Ember (pin
 *    `saved`, the offline downloads store) and puts a tagged copy in
 *    Music/Ember. It plays offline like any download.
 *  - Desktop app: the shell downloads the tagged file to Music/Ember and
 *    the engine plays it from there (lib/saveFile/tauri).
 *  - A browser: a plain file download. A web page cannot read the
 *    Downloads folder, so Ember does not play it back; the menu says
 *    "Download file", not "Save".
 *  - The iPhone app and an app build from before this: nothing (a WebView
 *    has no plain download either).
 *
 *  The Android and desktop apps have "Download file" too, beside "Save song
 *  file": the browser's download, ending in the system's Save window
 *  (saveSongFileAs). The app writes the file where the user said and keeps
 *  no record of it.
 *
 *  Personal use on your own devices: not advertised anywhere. */

import { apiUrl } from '@/lib/api';
import { detectShell } from '@/lib/playback/detectShell';
import {
  nativeCanSave,
  nativeCanSaveAs,
  nativeOfflinePresent,
  nativeRemoveSaved,
  nativeRetrySaved,
  nativeSave,
  nativeSaveAs,
} from '@/lib/offlineNative';
import { useOfflineStore } from '@/stores/useOfflineStore';
import type { Track } from '@/types/track';
import { canSaveSongFile, songFileName, songFileStem, songFileUrl } from './fileName';
import { desktopSaved, type DesktopSaved } from './tauri';
import type { SavedSong } from './types';

export type SaveTarget = 'android' | 'desktop' | 'browser' | 'none';

/** Where a save goes on this device. Desktop counts only once the shell
 *  has answered `saved_list` (an older desktop build never does). */
export function saveTarget(): SaveTarget {
  if (typeof window === 'undefined') return 'none';
  if (nativeOfflinePresent()) return nativeCanSave() ? 'android' : 'none';
  const shell = detectShell();
  if (shell === 'tauri') return useOfflineStore.getState().savedReady ? 'desktop' : 'none';
  if (shell === 'capacitor') return 'none';
  return 'browser';
}

/** Whether this app can ask where to put a song file ("Download file" in an
 *  app; a browser has its own, saveTarget). Desktop only once the shell has
 *  said so (hydrateSaveAs). */
export function canSaveAs(): boolean {
  if (typeof window === 'undefined') return false;
  if (nativeOfflinePresent()) return nativeCanSaveAs();
  return detectShell() === 'tauri' && useOfflineStore.getState().saveAsReady;
}

/** The menu item's words for this device. */
export function saveLabel(target: SaveTarget): string {
  return target === 'browser' ? 'Download file' : 'Save song file';
}

/** Where a saved song lands, for the toast. */
export const SAVE_FOLDER_TEXT = 'Music/Ember';

let desktop: DesktopSaved = desktopSaved;
/** Tests only. */
export function _setDesktopSaved(d: DesktopSaved): void {
  desktop = d;
}

/** Reads the desktop app's saved songs into the offline store. Android's
 *  arrive with the plugin's status (lib/offline hydrateOfflineStore). Never
 *  throws: an older desktop build just has none. */
export async function hydrateSavedSongs(): Promise<void> {
  if (typeof window === 'undefined' || nativeOfflinePresent() || detectShell() !== 'tauri') return;
  try {
    useOfflineStore.getState().setDesktopSaved(await desktop.list());
  } catch {
    // No saved_* commands in this build: the menu offers nothing.
  }
}

/** Asks the desktop app once whether it can open a Save window. Apart from
 *  hydrateSavedSongs, so a shell that has only the older commands still
 *  offers those. Never throws. */
export async function hydrateSaveAs(): Promise<void> {
  if (typeof window === 'undefined' || nativeOfflinePresent() || detectShell() !== 'tauri') return;
  try {
    if (await desktop.canSaveAs()) useOfflineStore.setState({ saveAsReady: true });
  } catch {
    // An older build: no "Download file" there.
  }
}

/** What a save did, for the caller's toast. */
export type SaveOutcome =
  | { kind: 'saving' }
  | { kind: 'saved'; location: string }
  | { kind: 'downloading' }
  | { kind: 'already'; location: string };

/** A plain file download in a browser: a link with `download`. The host
 *  answers with Content-Disposition, so the name is right either way. */
export function startBrowserDownload(track: Track, doc: Document = document): void {
  const a = doc.createElement('a');
  a.href = apiUrl(songFileUrl(track));
  a.download = songFileName(track);
  a.rel = 'noopener';
  a.style.display = 'none';
  doc.body.appendChild(a);
  a.click();
  a.remove();
}

/** How long a browser waits for the host to build a file before giving up. */
const BROWSER_WAIT_MS = 10 * 60_000;

/** The host's refusal as a sentence. */
async function refusalText(res: Response): Promise<string> {
  if (res.status === 401 || res.status === 403) return 'Sign in again to save songs.';
  if (res.status === 429) return 'Too many saves, try again later.';
  let said = '';
  if ((res.headers.get('content-type') ?? '').includes('json')) {
    try {
      const body = (await res.json()) as { error?: unknown };
      if (typeof body.error === 'string') said = body.error;
    } catch {
      // Not JSON after all: the sentence below.
    }
  }
  if (res.status === 410) return said || 'This song is not available any more.';
  // A 4xx carries a sentence meant for people; a 5xx may be a proxy's page.
  if (res.status < 500 && said) return said;
  return "Couldn't make the song file, try again later.";
}

/** A browser save: asks the host first (`ready=1`) and waits while it
 *  builds the file, so a refusal shows as a toast instead of an error page
 *  saved as `Song.m4a`; then the plain download. An app passes its own last
 *  step (`download`, with the file's type as the host said it). Rejects with
 *  a sentence. */
export async function prepareBrowserDownload(
  track: Track,
  deps: { fetcher?: typeof fetch; sleep?: (ms: number) => Promise<void>; download?: (t: Track, type?: string) => void | Promise<void> } = {},
): Promise<void> {
  const fetcher = deps.fetcher ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const url = `${apiUrl(songFileUrl(track))}&ready=1`;
  const until = Date.now() + BROWSER_WAIT_MS;
  let ready: Response;
  for (;;) {
    let res: Response;
    try {
      res = await fetcher(url, { credentials: 'same-origin', cache: 'no-store' });
    } catch {
      throw new Error("Couldn't reach the server, try again.");
    }
    if (res.status === 200) {
      ready = res;
      break;
    }
    if ((res.status === 202 || res.status === 503) && Date.now() < until) {
      const after = Number(res.headers.get('retry-after'));
      await sleep(Math.min(Math.max(Number.isFinite(after) && after > 0 ? after : 3, 1), 10) * 1000);
      continue;
    }
    throw new Error(await refusalText(res));
  }
  if (!deps.download) return startBrowserDownload(track);
  const said = (await ready.json().catch(() => null)) as { type?: unknown } | null;
  await deps.download(track, typeof said?.type === 'string' ? said.type : undefined);
}

/** "Download file" in an app: waits for the host like a browser does, then
 *  the system's Save window and the file at the place picked there. Rejects
 *  with a sentence to show when it cannot. */
export async function saveSongFileAs(track: Track): Promise<'saved' | 'cancelled'> {
  if (!canSaveSongFile(track)) throw new Error("This song can't be saved as a file.");
  if (!canSaveAs()) throw new Error("Saving song files isn't available here.");
  let cancelled = false;
  await prepareBrowserDownload(track, {
    download: async (t, type) => {
      try {
        const reply = nativeOfflinePresent()
          ? await nativeSaveAs(t, songFileUrl(t), songFileStem(t), type)
          : await desktop.saveAs(t, type);
        cancelled = reply?.cancelled === true;
      } catch (e) {
        throw new Error(saveError(e));
      }
    },
  });
  return cancelled ? 'cancelled' : 'saved';
}

/** Saves the song as a file where this device keeps them. Rejects with a
 *  sentence to show when it cannot. */
export async function saveSongFile(track: Track): Promise<SaveOutcome> {
  if (!canSaveSongFile(track)) throw new Error("This song can't be saved as a file.");
  const target = saveTarget();
  const store = useOfflineStore.getState();
  const known = store.saved.find((s) => s.id === track.id);
  if (known && known.state !== 'failed' && target !== 'browser') {
    return known.state === 'saved' ? { kind: 'already', location: known.location || SAVE_FOLDER_TEXT } : { kind: 'saving' };
  }
  switch (target) {
    case 'android': {
      try {
        store.setNativeStatus(await nativeSave(track, songFileUrl(track), songFileStem(track)));
      } catch (e) {
        throw new Error(saveError(e));
      }
      return { kind: 'saving' };
    }
    case 'desktop': {
      const pending: SavedSong = {
        id: track.id, title: track.title, artist: track.artist, fileName: songFileName(track),
        location: SAVE_FOLDER_TEXT, bytes: 0, state: 'saving', savedAt: Date.now(), track,
      };
      useOfflineStore.setState((s) => ({ saved: [...s.saved.filter((x) => x.id !== track.id), pending] }));
      try {
        const song = await desktop.save(track);
        await hydrateSavedSongs();
        return { kind: 'saved', location: song.location || SAVE_FOLDER_TEXT };
      } catch (e) {
        useOfflineStore.setState((s) => ({ saved: s.saved.filter((x) => x.id !== track.id) }));
        throw new Error(saveError(e));
      }
    }
    case 'browser':
      await prepareBrowserDownload(track);
      return { kind: 'downloading' };
    default:
      throw new Error("Saving song files isn't available here.");
  }
}

/** The shell's reason as a sentence (saved.rs and the Android plugin
 *  answer plain text). */
function saveError(e: unknown): string {
  const m = e instanceof Error ? e.message : typeof e === 'string' ? e : '';
  if (/space/i.test(m)) return 'Not enough space to save the song.';
  if (/401|sign in/i.test(m)) return 'Sign in again to save songs.';
  if (/429/.test(m)) return 'Too many saves, try again later.';
  return m ? `Couldn't save the song: ${m}` : "Couldn't save the song.";
}

/** Stops keeping a saved song. `deleteFile` also deletes the file itself
 *  (Music/Ember); otherwise it stays there as a plain file. */
export async function removeSavedSong(id: string, deleteFile: boolean): Promise<void> {
  if (nativeOfflinePresent()) {
    useOfflineStore.getState().setNativeStatus(await nativeRemoveSaved(id, deleteFile));
    return;
  }
  await desktop.remove(id, deleteFile);
  await hydrateSavedSongs();
}

/** Tries a failed save again (Android: the plugin keeps the song). */
export async function retrySavedSong(song: SavedSong): Promise<void> {
  if (nativeOfflinePresent()) {
    useOfflineStore.getState().setNativeStatus(await nativeRetrySaved(song.id));
    return;
  }
  if (song.track) await saveSongFile(song.track);
}

export async function showSavedFolder(): Promise<void> {
  await desktop.showFolder();
}

/** The bytes saved songs take that the Downloads total does not count
 *  yet: on desktop they live outside browser storage. Android counts them
 *  in its own total already. */
export function savedBytesOutsideDownloads(saved: readonly SavedSong[], native: boolean): number {
  if (native) return 0;
  return saved.reduce((n, s) => n + (s.state === 'saved' ? s.bytes : 0), 0);
}
