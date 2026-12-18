/** Lyrics saved with downloads (lib/offline/lyrics): a downloaded song gets
 *  its lyrics in browser storage, a removed download loses them, and a run
 *  with no connection or at the server's limit stops politely. Both download
 *  stores are covered through their real OfflineSource: browser storage
 *  (OPFS manifests, the web and desktop path) and the Android app's
 *  EmberOffline plugin (a fake on window.Capacitor). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDir } from '@/test-utils/fakeOpfs';
import { makeTrack } from '@/test-utils/fakeBackend';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { resetConnectivityForTests, setConnectivity } from '@/stores/useConnectivity';
import { LYRICS_BUSY_MESSAGE, type LyricsResult } from '@/lib/lyrics/fetch';
import { browserSource, nativeSource, type OfflineSource } from '@/lib/offline/source';
import type { Track } from '@/types/track';
import {
  LYRICS_SYNC_DEBOUNCE_MS,
  readSavedLyrics,
  savedLyricsIds,
  startLyricsSync,
  syncSavedLyrics,
  type LyricsSyncDeps,
} from './lyrics';

vi.mock('@/lib/api', () => ({ apiUrl: (u: string) => u }));

const A = makeTrack({ id: 'youtube:a', sourceId: 'a', title: 'Alpha', artist: 'Band', durationSec: 200 });
const B = makeTrack({ id: 'youtube:b', sourceId: 'b', title: 'Beta', artist: 'Band', durationSec: 180 });
const C = makeTrack({ id: 'youtube:c', sourceId: 'c', title: 'Gamma', artist: 'Band', durationSec: 150 });

const words = (t: Track): LyricsResult => ({ lyrics: `${t.title} words`, source: 'lrclib', url: null, synced: [{ time: 1, text: t.title }] });

let root: FakeDir;
const fetchLyricsFake = vi.fn(async (t: Track) => words(t));

function deps(source: OfflineSource, extra: Partial<LyricsSyncDeps> = {}): LyricsSyncDeps {
  return { source: () => source, fetch: fetchLyricsFake, online: () => true, sleep: async () => {}, ...extra };
}

/** A browser-storage download of these songs, as lib/offline writes it. */
async function browserDownload(id: string, tracks: Track[]) {
  const dir = await (await root.getDirectoryHandle('playlists', { create: true })).getDirectoryHandle(id, { create: true });
  dir.put('manifest.json', JSON.stringify({
    schemaVersion: 1, playlistId: id, name: id, artworkFile: null, downloadedAt: '',
    tracks: tracks.map((t) => ({ id: t.id, sourceId: t.sourceId, title: t.title, artist: t.artist, artistId: null, album: null, durationSec: t.durationSec, audioFile: `audio/${t.id}.m4a`, artFile: null, bytesAudio: 1, bytesArt: 0 })),
  }));
  useOfflineStore.setState((s) => ({ downloaded: [...new Set([...s.downloaded, id])], hydrated: true }));
}
async function browserRemove(id: string) {
  await root.dir('playlists').removeEntry(id);
  useOfflineStore.setState((s) => ({ downloaded: s.downloaded.filter((d) => d !== id) }));
}

/** The Android app's pins, as EmberOffline reports them. */
const nativePins = new Map<string, Track[]>();
function installNativePlugin() {
  const status = async () => ({
    pins: [...nativePins].map(([id, ts]) => ({ id, name: id, total: ts.length, done: ts.length, failed: 0, downloading: false, trackIds: ts.map((t) => t.id) })),
    trackFiles: Object.fromEntries([...nativePins.values()].flat().map((t) => [t.id, `/files/${t.sourceId}.m4a`])),
    totalBytes: 0,
  });
  (window as unknown as { Capacitor: unknown }).Capacitor = {
    Plugins: { EmberOffline: { status, tracks: async ({ id }: { id: string }) => ({ tracks: nativePins.get(id) ?? [] }), addListener: () => {} } },
  };
  return status;
}

const lyricsFiles = () => {
  try {
    return root.dir('lyrics').names();
  } catch {
    return [];
  }
};

beforeEach(() => {
  root = new FakeDir();
  Object.defineProperty(navigator, 'storage', { configurable: true, value: { getDirectory: async () => root } });
  // OPFS writable (lib/opfs opfsWritable).
  vi.stubGlobal('FileSystemFileHandle', class { createWritable() {} });
  fetchLyricsFake.mockReset();
  fetchLyricsFake.mockImplementation(async (t: Track) => words(t));
  nativePins.clear();
  useOfflineStore.setState({ downloaded: [], pins: [], trackFiles: {}, webFiles: {}, hydrated: false });
  resetConnectivityForTests('online');
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as unknown as { Capacitor?: unknown }).Capacitor;
  vi.useRealTimers();
});

describe('saved lyrics: browser storage downloads (web, desktop)', () => {
  it('a downloaded song gets its lyrics, one request each', async () => {
    await browserDownload('pl1', [A, B]);
    const r = await syncSavedLyrics(deps(browserSource));
    expect(r).toMatchObject({ saved: 2, removed: 0, failed: 0 });
    expect(fetchLyricsFake).toHaveBeenCalledTimes(2);
    expect(await readSavedLyrics(A.id)).toEqual(words(A));
    expect((await savedLyricsIds()).sort()).toEqual([A.id, B.id]);
  });

  it('a second run asks for nothing already saved', async () => {
    await browserDownload('pl1', [A, B]);
    await syncSavedLyrics(deps(browserSource));
    fetchLyricsFake.mockClear();
    await browserDownload('pl2', [B, C]);
    const r = await syncSavedLyrics(deps(browserSource));
    expect(r.saved).toBe(1);
    expect(fetchLyricsFake.mock.calls.map((c) => c[0].id)).toEqual([C.id]);
  });

  it('removing a download removes its lyrics, but not those of a song another download still holds', async () => {
    await browserDownload('pl1', [A, B]);
    await browserDownload('pl2', [B]);
    await syncSavedLyrics(deps(browserSource));
    await browserRemove('pl1');
    const r = await syncSavedLyrics(deps(browserSource));
    expect(r.removed).toBe(1);
    expect(await savedLyricsIds()).toEqual([B.id]);
    expect(await readSavedLyrics(A.id)).toBeNull();
  });

  it('removing every download removes every saved lyric', async () => {
    await browserDownload('pl1', [A]);
    await syncSavedLyrics(deps(browserSource));
    await browserRemove('pl1');
    await syncSavedLyrics(deps(browserSource));
    expect(lyricsFiles()).toEqual([]);
  });

  it('"no lyrics" is saved too, so it is not asked again', async () => {
    await browserDownload('pl1', [A]);
    fetchLyricsFake.mockResolvedValue({ lyrics: null, source: 'none', url: null });
    await syncSavedLyrics(deps(browserSource));
    expect(await readSavedLyrics(A.id)).toEqual({ lyrics: null, source: 'none', url: null });
    fetchLyricsFake.mockClear();
    await syncSavedLyrics(deps(browserSource));
    expect(fetchLyricsFake).not.toHaveBeenCalled();
  });
});

describe('saved lyrics: Android app downloads (EmberOffline)', () => {
  it('a pinned song gets its lyrics; unpinning removes them', async () => {
    const status = installNativePlugin();
    nativePins.set('liked', [A, B]);
    useOfflineStore.getState().setNativeStatus(await status());
    await syncSavedLyrics(deps(nativeSource));
    expect((await savedLyricsIds()).sort()).toEqual([A.id, B.id]);
    expect(fetchLyricsFake.mock.calls.map((c) => c[0].title).sort()).toEqual(['Alpha', 'Beta']);

    nativePins.set('liked', [B]);
    useOfflineStore.getState().setNativeStatus(await status());
    await syncSavedLyrics(deps(nativeSource));
    expect(await savedLyricsIds()).toEqual([B.id]);

    nativePins.clear();
    useOfflineStore.getState().setNativeStatus(await status());
    await syncSavedLyrics(deps(nativeSource));
    expect(await savedLyricsIds()).toEqual([]);
  });
});

describe('saved lyrics: when not to', () => {
  it('offline: asks for nothing, keeps what is saved', async () => {
    await browserDownload('pl1', [A]);
    await syncSavedLyrics(deps(browserSource));
    await browserDownload('pl2', [B]);
    fetchLyricsFake.mockClear();
    const r = await syncSavedLyrics(deps(browserSource, { online: () => false }));
    expect(r.stopped).toBe('offline');
    expect(fetchLyricsFake).not.toHaveBeenCalled();
    expect(await savedLyricsIds()).toEqual([A.id]);
  });

  it("the server's limit stops the run (to be tried again later)", async () => {
    await browserDownload('pl1', [A, B, C]);
    fetchLyricsFake.mockImplementation(async (t: Track) => {
      if (t.id === B.id) throw new Error(LYRICS_BUSY_MESSAGE);
      return words(t);
    });
    const r = await syncSavedLyrics(deps(browserSource));
    expect(r).toMatchObject({ saved: 1, stopped: 'busy' });
    expect(fetchLyricsFake).toHaveBeenCalledTimes(2);
  });

  it('one song the server fails on costs that song only, and is not saved', async () => {
    await browserDownload('pl1', [A, B]);
    fetchLyricsFake.mockImplementation(async (t: Track) => {
      if (t.id === A.id) throw new Error('lyrics helper failed');
      return words(t);
    });
    const r = await syncSavedLyrics(deps(browserSource));
    expect(r).toMatchObject({ saved: 1, failed: 1 });
    expect(await savedLyricsIds()).toEqual([B.id]);
  });

  it('a read of the downloads that comes back empty while the store says otherwise deletes nothing', async () => {
    await browserDownload('pl1', [A]);
    await syncSavedLyrics(deps(browserSource));
    const broken: OfflineSource = { collections: async () => [], tracks: async () => [], isLocal: () => false };
    await syncSavedLyrics(deps(broken));
    expect(await savedLyricsIds()).toEqual([A.id]);
  });
});

describe('startLyricsSync', () => {
  it('a download finishing starts a run after the debounce; the connection coming back resumes one', async () => {
    vi.useFakeTimers();
    let online = false;
    const stop = startLyricsSync(deps(browserSource, { online: () => online }));
    await browserDownload('pl1', [A]);
    await vi.advanceTimersByTimeAsync(LYRICS_SYNC_DEBOUNCE_MS + 10);
    expect(fetchLyricsFake).not.toHaveBeenCalled();

    online = true;
    setConnectivity('offline');
    setConnectivity('online');
    await vi.advanceTimersByTimeAsync(LYRICS_SYNC_DEBOUNCE_MS + 10);
    expect(fetchLyricsFake).toHaveBeenCalledTimes(1);
    expect(await savedLyricsIds()).toEqual([A.id]);
    stop();
  });

  it('nothing runs before the downloads are known (boot)', async () => {
    vi.useFakeTimers();
    const stop = startLyricsSync(deps(browserSource));
    await vi.advanceTimersByTimeAsync(LYRICS_SYNC_DEBOUNCE_MS * 3);
    expect(fetchLyricsFake).not.toHaveBeenCalled();
    stop();
  });
});
