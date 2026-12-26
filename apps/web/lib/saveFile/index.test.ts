import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Track } from '@/types/track';
import type { NativeStatus, SaveAsReply } from '@/lib/offlineNative';
import { useOfflineStore } from '@/stores/useOfflineStore';
import {
  _setDesktopSaved,
  canSaveAs,
  hydrateSaveAs,
  hydrateSavedSongs,
  removeSavedSong,
  retrySavedSong,
  saveLabel,
  saveSongFile,
  saveSongFileAs,
  saveTarget,
  savedBytesOutsideDownloads,
  startBrowserDownload,
  prepareBrowserDownload,
} from './index';
import type { DesktopSaved } from './tauri';
import type { SavedSong } from './types';

const track: Track = {
  id: 'youtube:abcdefghijk',
  source: 'youtube',
  sourceId: 'abcdefghijk',
  title: 'One More Time',
  artist: 'Daft Punk',
  artistId: null,
  album: 'Discovery',
  albumId: null,
  durationSec: 320,
  artworkUrl: 'https://i.ytimg.com/vi/abcdefghijk/hq.jpg',
  streamUrl: '/api/youtube/stream/abcdefghijk',
};

const status = (saved: SavedSong[] = []): NativeStatus => ({ pins: [], trackFiles: { [track.id]: '/data/offline/audio/x.m4a' }, totalBytes: 4, saved });
const savedSong = (over: Partial<SavedSong> = {}): SavedSong => ({
  id: track.id, title: track.title, artist: track.artist, fileName: 'Daft Punk - One More Time.m4a',
  location: 'Music/Ember', bytes: 4_000_000, state: 'saved', savedAt: 1, ...over,
});

type W = Window & { Capacitor?: unknown; __TAURI_INTERNALS__?: unknown };
const w = window as W;

function androidApp(methods: Record<string, unknown>) {
  w.Capacitor = { isNativePlatform: () => true, Plugins: { EmberOffline: methods } };
}

function desktopApp() {
  w.__TAURI_INTERNALS__ = {};
  const d = {
    list: vi.fn(async (): Promise<SavedSong[]> => []),
    save: vi.fn<(t: Track) => Promise<SavedSong>>(async () => savedSong({ location: '/Users/me/Music/Ember', path: '/Users/me/Music/Ember/Daft Punk - One More Time.m4a' })),
    canSaveAs: vi.fn(async () => true),
    saveAs: vi.fn<(t: Track, mime?: string) => Promise<SaveAsReply>>(async () => ({ cancelled: false, name: 'x.m4a' })),
    remove: vi.fn<(id: string, deleteFile: boolean) => Promise<void>>(async () => {}),
    showFolder: vi.fn(async () => {}),
  };
  _setDesktopSaved(d satisfies DesktopSaved);
  return d;
}

beforeEach(() => {
  useOfflineStore.setState({ saved: [], savedReady: false, saveAsReady: false, trackFiles: {}, pins: [] });
});
afterEach(() => {
  delete w.Capacitor;
  delete w.__TAURI_INTERNALS__;
});

describe('saveTarget', () => {
  it('a browser downloads a plain file', () => {
    expect(saveTarget()).toBe('browser');
    expect(saveLabel('browser')).toBe('Download file');
  });

  it('the Android app saves, an APK from before cannot', () => {
    androidApp({ status: vi.fn(), save: vi.fn() });
    expect(saveTarget()).toBe('android');
    expect(saveLabel('android')).toBe('Save song file');
    androidApp({ status: vi.fn() });
    expect(saveTarget()).toBe('none');
  });

  it('the iPhone app offers nothing', () => {
    w.Capacitor = { isNativePlatform: () => true, Plugins: {} };
    expect(saveTarget()).toBe('none');
  });

  it('the desktop app only once the shell answered saved_list', async () => {
    const d = desktopApp();
    expect(saveTarget()).toBe('none');
    await hydrateSavedSongs();
    expect(d.list).toHaveBeenCalled();
    expect(saveTarget()).toBe('desktop');
  });

  it('an older desktop build (no saved_* commands) stays at none', async () => {
    const d = desktopApp();
    d.list.mockRejectedValueOnce(new Error('Command saved_list not allowed by ACL'));
    await hydrateSavedSongs();
    expect(saveTarget()).toBe('none');
  });
});

describe('saveSongFile', () => {
  it('Android: the plugin keeps it and copies it to Music/Ember', async () => {
    const save = vi.fn(async () => status([savedSong({ state: 'saving' })]));
    androidApp({ status: vi.fn(), save });
    expect(await saveSongFile(track)).toEqual({ kind: 'saving' });
    const arg = (save.mock.calls[0] as unknown as [{ track: Track; fileUrl: string; fileName: string }])[0];
    expect(arg.track).toBe(track);
    expect(arg.fileName).toBe('Daft Punk - One More Time');
    expect(arg.fileUrl).toMatch(/^\/api\/tracks\/youtube%3Aabcdefghijk\/file\?/);
    expect(new URL(arg.fileUrl, 'http://h').searchParams.get('album')).toBe('Discovery');
    // The status lands in the store: the app copy is a downloaded file.
    expect(useOfflineStore.getState().saved[0].state).toBe('saving');
    expect(useOfflineStore.getState().trackFiles[track.id]).toBeTruthy();
  });

  it('Android: a song already saved is not fetched again', async () => {
    const save = vi.fn();
    androidApp({ status: vi.fn(), save });
    useOfflineStore.setState({ saved: [savedSong()] });
    expect(await saveSongFile(track)).toEqual({ kind: 'already', location: 'Music/Ember' });
    expect(save).not.toHaveBeenCalled();
  });

  it('Android: a full phone is said in words', async () => {
    androidApp({ status: vi.fn(), save: vi.fn(async () => { throw new Error('Not enough space'); }) });
    await expect(saveSongFile(track)).rejects.toThrow('Not enough space to save the song.');
  });

  it('desktop: the shell saves it, then the list is read again and plays from the file', async () => {
    const d = desktopApp();
    await hydrateSavedSongs();
    const saved = savedSong({ location: '/Users/me/Music/Ember', path: '/Users/me/Music/Ember/x.m4a' });
    d.list.mockResolvedValueOnce([saved]);
    expect(await saveSongFile(track)).toEqual({ kind: 'saved', location: '/Users/me/Music/Ember' });
    expect(d.save).toHaveBeenCalledWith(track);
    expect(useOfflineStore.getState().saved).toEqual([saved]);
    // Its path is the "downloaded copy" every offline check reads.
    expect(useOfflineStore.getState().trackFiles).toEqual({ [track.id]: '/Users/me/Music/Ember/x.m4a' });
  });

  it('desktop: a failed save leaves nothing behind and says why', async () => {
    const d = desktopApp();
    await hydrateSavedSongs();
    d.save.mockRejectedValueOnce('Not enough space: 120 MB free');
    await expect(saveSongFile(track)).rejects.toThrow('Not enough space to save the song.');
    expect(useOfflineStore.getState().saved).toEqual([]);
  });

  it('browser: checks the file is ready, then a link with download, to the file route', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ status: 'ready' }));
    vi.stubGlobal('fetch', fetcher);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.getAttribute('href')).toMatch(/\/api\/tracks\/youtube%3Aabcdefghijk\/file\?/);
      expect(this.getAttribute('href')).not.toContain('ready=1');
      expect(this.download).toBe('Daft Punk - One More Time.m4a');
    });
    expect(await saveSongFile(track)).toEqual({ kind: 'downloading' });
    expect(String(fetcher.mock.calls[0][0])).toContain('ready=1');
    expect(click).toHaveBeenCalledTimes(1);
    // The link is gone again.
    expect(document.querySelector('a[download]')).toBeNull();
    click.mockRestore();
    vi.unstubAllGlobals();
  });

  it('browser: waits while the host builds the file', async () => {
    const replies = [
      Response.json({ status: 'building' }, { status: 202, headers: { 'Retry-After': '1' } }),
      Response.json({ error: 'busy' }, { status: 503, headers: { 'Retry-After': '1' } }),
      Response.json({ status: 'ready' }),
    ];
    const fetcher = vi.fn<typeof fetch>(async () => replies.shift()!);
    const sleep = vi.fn(async () => {});
    const download = vi.fn();
    await prepareBrowserDownload(track, { fetcher, sleep, download });
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('browser: a refusal is said in words and nothing is downloaded (no error saved as a song)', async () => {
    const cases: [Response, RegExp][] = [
      [Response.json({ error: 'Sign in to save song files.' }, { status: 401 }), /Sign in again/],
      [Response.json({ error: 'Too many' }, { status: 429, headers: { 'Retry-After': '60' } }), /Too many saves/],
      [Response.json({ error: 'This song is not available any more.' }, { status: 410 }), /not available any more/],
      [Response.json({ error: "Couldn't make the song file, try again later." }, { status: 502 }), /Couldn't make the song file/],
      [new Response('<html>oops</html>', { status: 500, headers: { 'content-type': 'text/html' } }), /Couldn't make the song file/],
    ];
    for (const [res, msg] of cases) {
      const download = vi.fn();
      await expect(
        prepareBrowserDownload(track, { fetcher: vi.fn<typeof fetch>(async () => res), sleep: async () => {}, download }),
      ).rejects.toThrow(msg);
      expect(download).not.toHaveBeenCalled();
    }
  });

  it('browser: no connection is said too', async () => {
    const download = vi.fn();
    await expect(
      prepareBrowserDownload(track, { fetcher: vi.fn<typeof fetch>(async () => { throw new TypeError('Failed to fetch'); }), sleep: async () => {}, download }),
    ).rejects.toThrow(/Couldn't reach the server/);
  });

  it('refuses a song with no file and a device with no way to save', async () => {
    await expect(saveSongFile({ ...track, source: 'station' })).rejects.toThrow(/can't be saved/);
    w.Capacitor = { isNativePlatform: () => true, Plugins: {} };
    await expect(saveSongFile(track)).rejects.toThrow(/isn't available here/);
  });
});

describe('canSaveAs', () => {
  it('Android: only with the plugin method', () => {
    androidApp({ status: vi.fn(), save: vi.fn(), saveAs: vi.fn() });
    expect(canSaveAs()).toBe(true);
    androidApp({ status: vi.fn(), save: vi.fn() });
    expect(canSaveAs()).toBe(false);
    expect(saveTarget()).toBe('android');
  });

  it('desktop: once the shell said so, without touching savedReady', async () => {
    desktopApp();
    expect(canSaveAs()).toBe(false);
    await hydrateSaveAs();
    expect(canSaveAs()).toBe(true);
    expect(useOfflineStore.getState().savedReady).toBe(false);
  });

  it('desktop: an older build refuses the question, or never answers it, and keeps Save song file', async () => {
    const d = desktopApp();
    d.canSaveAs.mockRejectedValueOnce('Command can_save_as not allowed by ACL');
    await Promise.all([hydrateSavedSongs(), hydrateSaveAs()]);
    expect(canSaveAs()).toBe(false);
    expect(saveTarget()).toBe('desktop');
    d.canSaveAs.mockReturnValueOnce(new Promise(() => {}));
    void hydrateSaveAs();
    await hydrateSavedSongs();
    expect(canSaveAs()).toBe(false);
    expect(saveTarget()).toBe('desktop');
  });

  it('a browser and the iPhone app: no', async () => {
    await hydrateSaveAs();
    expect(canSaveAs()).toBe(false);
    w.Capacitor = { isNativePlatform: () => true, Plugins: {} };
    expect(canSaveAs()).toBe(false);
  });
});

describe('saveSongFileAs', () => {
  const host = (...replies: Response[]) => vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => replies.shift()!));
  const ready = (type?: string) => Response.json({ status: 'ready', type });
  afterEach(() => vi.unstubAllGlobals());

  it('Android: waits for the host, then hands the file route, name and type to the plugin', async () => {
    const saveAs = vi.fn(async () => ({ saved: true, name: 'x.mp3' }));
    androidApp({ status: vi.fn(), save: vi.fn(), saveAs });
    host(ready('audio/mpeg'));
    expect(await saveSongFileAs(track)).toBe('saved');
    expect(saveAs).toHaveBeenCalledExactlyOnceWith({
      track, fileUrl: expect.stringMatching(/^\/api\/tracks\/youtube%3Aabcdefghijk\/file\?/), fileName: 'Daft Punk - One More Time', mime: 'audio/mpeg',
    });
    // The user's own file: not among Saved songs.
    expect(useOfflineStore.getState().saved).toEqual([]);
  });

  it('desktop: the shell saves it, no record kept', async () => {
    const d = desktopApp();
    await hydrateSaveAs();
    host(ready('audio/mp4'));
    expect(await saveSongFileAs(track)).toBe('saved');
    expect(d.saveAs).toHaveBeenCalledExactlyOnceWith(track, 'audio/mp4');
    expect(d.save).not.toHaveBeenCalled();
    expect(useOfflineStore.getState().saved).toEqual([]);
  });

  it('a closed Save window is cancelled, not an error', async () => {
    const d = desktopApp();
    await hydrateSaveAs();
    d.saveAs.mockResolvedValueOnce({ cancelled: true, name: null });
    host(ready());
    expect(await saveSongFileAs(track)).toBe('cancelled');
    androidApp({ status: vi.fn(), saveAs: vi.fn(async () => ({ cancelled: true })) });
    host(ready());
    expect(await saveSongFileAs(track)).toBe('cancelled');
  });

  it('a refusal by the host opens no window', async () => {
    const d = desktopApp();
    await hydrateSaveAs();
    host(Response.json({ error: 'This song is not available any more.' }, { status: 410 }));
    await expect(saveSongFileAs(track)).rejects.toThrow('This song is not available any more.');
    expect(d.saveAs).not.toHaveBeenCalled();
  });

  it('a failure in the app is a plain sentence', async () => {
    const d = desktopApp();
    await hydrateSaveAs();
    for (const [said, want] of [
      ['not enough space on this computer', 'Not enough space to save the song.'],
      ['401: sign in again to save songs', 'Sign in again to save songs.'],
      ['the download broke off', "Couldn't save the song: the download broke off"],
    ]) {
      d.saveAs.mockRejectedValueOnce(said);
      host(ready());
      await expect(saveSongFileAs(track)).rejects.toThrow(want);
    }
  });

  it('refuses where there is no Save window, and a song with no file', async () => {
    await expect(saveSongFileAs(track)).rejects.toThrow(/isn't available here/);
    await expect(saveSongFileAs({ ...track, source: 'station' })).rejects.toThrow(/can't be saved/);
  });
});

describe('remove and retry', () => {
  it('Android: removeSaved, with or without the file', async () => {
    const removeSaved = vi.fn(async () => status([]));
    androidApp({ status: vi.fn(), save: vi.fn(), removeSaved });
    await removeSavedSong(track.id, true);
    expect(removeSaved).toHaveBeenCalledWith({ id: track.id, deleteFile: true });
    expect(useOfflineStore.getState().saved).toEqual([]);
  });

  it('desktop: saved_remove, then the list again', async () => {
    const d = desktopApp();
    await removeSavedSong(track.id, false);
    expect(d.remove).toHaveBeenCalledWith(track.id, false);
    expect(d.list).toHaveBeenCalled();
  });

  it('Android: retrySaved', async () => {
    const retrySaved = vi.fn(async () => status([savedSong({ state: 'saving' })]));
    androidApp({ status: vi.fn(), save: vi.fn(), retrySaved });
    await retrySavedSong(savedSong({ state: 'failed' }));
    expect(retrySaved).toHaveBeenCalledWith({ id: track.id });
  });
});

describe('savedBytesOutsideDownloads', () => {
  it('desktop counts its saved files; Android has them in its own total', () => {
    const list = [savedSong({ bytes: 10 }), savedSong({ id: 'b', bytes: 5, state: 'saving' })];
    expect(savedBytesOutsideDownloads(list, false)).toBe(10);
    expect(savedBytesOutsideDownloads(list, true)).toBe(0);
  });
});

it('startBrowserDownload works with any document', () => {
  const doc = document.implementation.createHTMLDocument('x');
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  startBrowserDownload(track, doc);
  expect(click).toHaveBeenCalled();
  click.mockRestore();
});
