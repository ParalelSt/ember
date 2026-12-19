/** The browser-storage (OPFS) playlist download: the web and desktop path.
 *  Android goes through the native plugin and is covered by its own tests.
 *
 *  The faults this guards (bughunt P09): a download saved files the player
 *  never read, an uploaded song always failed because the download asked the
 *  YouTube route for it, and one bad track threw away every track saved so
 *  far. A small in-memory OPFS stands in for navigator.storage. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTrack } from '@/test-utils/fakeBackend';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { useAutoCacheStore } from '@/stores/useAutoCacheStore';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { noneAdapter, type CacheAdapter } from '@/lib/autoCache/adapter';

vi.mock('@/lib/api', () => ({ apiUrl: (u: string) => u }));

import { cancelDownload, downloadPlaylist, hydrateOfflineStore, removeDownload } from './offline';

type Node = FakeDir | FakeFile;
class FakeFile {
  kind = 'file' as const;
  data: Uint8Array = new Uint8Array();
  constructor(public name: string, public parent: FakeDir) {}
  async getFile() { return new File([this.data as BlobPart], this.name); }
  async createWritable() {
    const chunks: Uint8Array[] = [];
    return {
      write: async (c: Uint8Array | string) => {
        if (diskFull && this.name.endsWith('.m4a')) throw new DOMException('quota', 'QuotaExceededError');
        chunks.push(typeof c === 'string' ? new TextEncoder().encode(c) : c);
      },
      close: async () => {
        const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
        let at = 0;
        for (const c of chunks) { out.set(c, at); at += c.byteLength; }
        this.data = out;
      },
      abort: async () => {},
    };
  }
  async move(name: string) {
    this.parent.children.delete(this.name);
    this.name = name;
    this.parent.children.set(name, this);
  }
}
class FakeDir {
  kind = 'directory' as const;
  children = new Map<string, Node>();
  async getDirectoryHandle(name: string, o: { create?: boolean } = {}) {
    let d = this.children.get(name);
    if (!d && o.create) { d = new FakeDir(); this.children.set(name, d); }
    if (!(d instanceof FakeDir)) throw new DOMException('missing', 'NotFoundError');
    return d;
  }
  async getFileHandle(name: string, o: { create?: boolean } = {}) {
    let f = this.children.get(name);
    if (!f && o.create) { f = new FakeFile(name, this); this.children.set(name, f); }
    if (!(f instanceof FakeFile)) throw new DOMException('missing', 'NotFoundError');
    return f;
  }
  async removeEntry(name: string) {
    if (!this.children.delete(name)) throw new DOMException('missing', 'NotFoundError');
  }
  async *entries() { yield* this.children.entries(); }
}

let root: FakeDir;
/** A full disk: every audio write is refused. */
let diskFull = false;
const fetchMock = vi.fn();
let urlCount = 0;

const audio = (bytes = 4) => new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-type': 'audio/mp4' } });

const YT = makeTrack({ id: 'youtube:a1', sourceId: 'a1', title: 'Song A', streamUrl: '/api/youtube/stream/a1' });
const BAD = makeTrack({ id: 'youtube:b2', sourceId: 'b2', title: 'Song B', streamUrl: '/api/youtube/stream/b2' });
const UP = makeTrack({ id: 'upload:u1', source: 'upload', sourceId: 'u1', title: 'My Upload', streamUrl: '/api/uploads/u1/stream' });
const PL = { id: 'pl1', name: 'Mix', created_at: '', artwork_url: null };

beforeEach(() => {
  root = new FakeDir();
  diskFull = false;
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { getDirectory: async () => root, persist: async () => true },
  });
  urlCount = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test/${++urlCount}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) =>
    url.includes('/b2') ? new Response('nope', { status: 500 }) : audio());
  vi.stubGlobal('fetch', fetchMock);
  useOfflineStore.setState({ downloaded: [], inFlight: {}, totalBytes: 0, trackFiles: {}, webFiles: {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const manifestIds = async () => {
  const dir = await root.getDirectoryHandle('playlists').then((d) => d.getDirectoryHandle('pl1'));
  const f = await (await dir.getFileHandle('manifest.json')).getFile();
  return (JSON.parse(await f.text()) as { tracks: { id: string }[] }).tracks.map((t) => t.id);
};

describe('downloadPlaylist (browser storage)', () => {
  it('fetches an uploaded song from its own stream URL, not the YouTube route', async () => {
    await downloadPlaylist(PL, [UP]);

    expect(fetchMock.mock.calls.map((c) => c[0])).toContain('/api/uploads/u1/stream');
    expect(await manifestIds()).toEqual(['upload:u1']);
  });

  it('skips a track that fails and keeps the rest, reporting the count', async () => {
    const result = await downloadPlaylist(PL, [YT, BAD, UP]);

    expect(result).toEqual({ saved: 2, failed: 1 });
    expect(await manifestIds()).toEqual(['youtube:a1', 'upload:u1']);
    expect(useOfflineStore.getState().downloaded).toContain('pl1');
  });

  it('does not save a sign-in page as audio', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes('/b2') ? new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } }) : audio());

    const result = await downloadPlaylist(PL, [YT, BAD]);

    expect(result).toEqual({ saved: 1, failed: 1 });
  });

  it('stops asking the server for songs once the disk is full', async () => {
    const more = ['q1', 'q2', 'q3'].map((id) => makeTrack({ id: `youtube:${id}`, sourceId: id, title: id, streamUrl: `/api/youtube/stream/${id}` }));
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/q1')) diskFull = true;
      return audio();
    });

    const result = await downloadPlaylist(PL, [YT, ...more]);

    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['/api/youtube/stream/a1', '/api/youtube/stream/q1']);
    expect(result).toEqual({ saved: 1, failed: 3 });
    expect(await manifestIds()).toEqual(['youtube:a1']);
  });

  it('two playlists downloaded at once both stay on the downloaded list', async () => {
    const PL2 = { id: 'pl2', name: 'Other', created_at: '', artwork_url: null };

    await Promise.all([downloadPlaylist(PL, [YT]), downloadPlaylist(PL2, [UP])]);

    const meta = JSON.parse(await (await (await root.getFileHandle('meta.json')).getFile()).text()) as {
      downloadedPlaylistIds: string[];
      totalBytes: number;
    };
    expect(meta.downloadedPlaylistIds.sort()).toEqual(['pl1', 'pl2']);
    expect(meta.totalBytes).toBe(8);
  });

  it('a cancelled download rejects as aborted, so the app does not say "Downloaded"', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/u1')) cancelDownload('pl1');
      return audio();
    });

    await expect(downloadPlaylist(PL, [YT, UP])).rejects.toMatchObject({ name: 'AbortError' });
    expect(useOfflineStore.getState().downloaded).not.toContain('pl1');
    expect(useOfflineStore.getState().inFlight.pl1).toBeUndefined();
  });

  it('still fails outright when nothing at all could be saved', async () => {
    await expect(downloadPlaylist(PL, [BAD])).rejects.toThrow();
    expect(useOfflineStore.getState().downloaded).not.toContain('pl1');
  });

  it('makes the saved files playable: each gets a local URL the player reads', async () => {
    await downloadPlaylist(PL, [YT, BAD, UP]);

    const web = useOfflineStore.getState().webFiles;
    expect(Object.keys(web).sort()).toEqual(['upload:u1', 'youtube:a1']);
    expect(web['youtube:a1']).toMatch(/^blob:/);
  });

  it('rebuilds those local URLs at boot from what is on disk', async () => {
    await downloadPlaylist(PL, [YT, UP]);
    useOfflineStore.setState({ webFiles: {} });

    await hydrateOfflineStore();

    expect(Object.keys(useOfflineStore.getState().webFiles).sort()).toEqual(['upload:u1', 'youtube:a1']);
  });

  it('updating a download counts its size once, not once per update', async () => {
    await downloadPlaylist(PL, [YT, UP]);
    expect(useOfflineStore.getState().totalBytes).toBe(8);

    await downloadPlaylist(PL, [YT, UP]);

    expect(useOfflineStore.getState().totalBytes).toBe(8);
    // And the size kept on disk for the next start agrees.
    useOfflineStore.setState({ totalBytes: 0 });
    await hydrateOfflineStore();
    expect(useOfflineStore.getState().totalBytes).toBe(8);
  });

  it('a download cancelled part way and then started again counts its size in full', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (!url.includes('/u1')) return audio();
      cancelDownload('pl1');
      throw new DOMException('Aborted', 'AbortError');
    });
    await expect(downloadPlaylist(PL, [YT, UP])).rejects.toMatchObject({ name: 'AbortError' });
    expect(useOfflineStore.getState().totalBytes).toBe(0);

    fetchMock.mockImplementation(async () => audio());
    await downloadPlaylist(PL, [YT, UP]);

    expect(useOfflineStore.getState().totalBytes).toBe(8);
    useOfflineStore.setState({ totalBytes: 0 });
    await hydrateOfflineStore();
    expect(useOfflineStore.getState().totalBytes).toBe(8);
  });

  it('copies another playlist’s local audio without a server request', async () => {
    await downloadPlaylist(PL, [YT]);
    fetchMock.mockClear();
    await downloadPlaylist({ ...PL, id: 'pl2' }, [YT]);
    expect(fetchMock.mock.calls.every(([url]) => url.startsWith('blob:'))).toBe(true);
    await removeDownload(PL.id);
    expect(useOfflineStore.getState().webFiles[YT.id]).toBeTruthy();
  });

  it('only fetches missing songs when extending a pin', async () => {
    await downloadPlaylist(PL, [YT]);
    fetchMock.mockClear();
    await downloadPlaylist(PL, [YT, UP]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await manifestIds()).toEqual([YT.id, UP.id]);
    expect(useOfflineStore.getState().totalBytes).toBe(8);
  });

  it('an update where nothing could be fetched leaves the earlier download in place', async () => {
    await downloadPlaylist(PL, [YT]);
    fetchMock.mockImplementation(async () => new Response('nope', { status: 500 }));

    await downloadPlaylist(PL, [YT, UP]).catch(() => {});

    expect(await manifestIds()).toEqual(['youtube:a1']);
    expect(useOfflineStore.getState().downloaded).toContain('pl1');
  });

  it('an update that fails outright puts the earlier download back', async () => {
    await downloadPlaylist(PL, [YT]);

    await expect(downloadPlaylist(PL, [BAD])).rejects.toThrow();

    expect(await manifestIds()).toEqual(['youtube:a1']);
    expect(useOfflineStore.getState().downloaded).toContain('pl1');
  });

  it('a song two playlists share is stored once, and stays until neither lists it', async () => {
    const PL2 = { id: 'pl2', name: 'Other', created_at: '', artwork_url: null };
    const sharedFiles = async () => [...(await root.getDirectoryHandle('tracks')).children.keys()];

    await downloadPlaylist(PL, [YT, UP]);
    await downloadPlaylist(PL2, [YT]);

    expect(await sharedFiles()).toEqual(['youtube%3Aa1.m4a', 'upload%3Au1.m4a']);
    expect(useOfflineStore.getState().totalBytes).toBe(8);

    await removeDownload(PL.id);
    expect(await sharedFiles()).toEqual(['youtube%3Aa1.m4a']);
    expect(useOfflineStore.getState().webFiles[YT.id]).toBeTruthy();
    expect(useOfflineStore.getState().totalBytes).toBe(4);

    await removeDownload(PL2.id);
    expect(await sharedFiles()).toEqual([]);
    expect(useOfflineStore.getState().totalBytes).toBe(0);
  });

  it('a song the auto cache holds is copied from it, not fetched from the server', async () => {
    const cache = { ...noneAdapter, localSrcFor: (id: string) => (id === YT.id ? 'blob:cache/a1' : null) } as CacheAdapter;
    useAutoCacheStore.setState({ adapter: cache });
    try {
      await downloadPlaylist(PL, [YT, UP]);
    } finally {
      useAutoCacheStore.setState({ adapter: noneAdapter });
    }

    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['blob:cache/a1', '/api/uploads/u1/stream']);
    expect(await manifestIds()).toEqual([YT.id, UP.id]);
  });

  it('a download saved before shared audio (its own copy in its folder) still plays', async () => {
    const dir = await (await root.getDirectoryHandle('playlists', { create: true })).getDirectoryHandle('old', { create: true });
    const audioDir = await dir.getDirectoryHandle('audio', { create: true });
    (await audioDir.getFileHandle('youtube:a1.m4a', { create: true })).data = new Uint8Array(4);
    const manifest = {
      schemaVersion: 1, playlistId: 'old', name: 'Old', artworkFile: null, downloadedAt: '',
      tracks: [{ id: YT.id, sourceId: 'a1', title: 'Song A', artist: '', artistId: null, album: null, durationSec: 1, audioFile: 'audio/youtube:a1.m4a', artFile: null, bytesAudio: 4, bytesArt: 0 }],
    };
    (await dir.getFileHandle('manifest.json', { create: true })).data = new TextEncoder().encode(JSON.stringify(manifest));

    await hydrateOfflineStore();

    expect(Object.keys(useOfflineStore.getState().webFiles)).toEqual([YT.id]);
  });

  it('with Data saver on, YouTube songs are fetched as the small copy (Android app or an Opus browser)', async () => {
    const w = window as unknown as { Capacitor?: unknown };
    w.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' };
    useSettingsStore.setState({ dataSaver: true });
    const Y11 = makeTrack({ id: 'youtube:abcdefghijk', sourceId: 'abcdefghijk', title: 'Real id', streamUrl: '/api/youtube/stream/abcdefghijk' });
    try {
      await downloadPlaylist(PL, [Y11, UP]);
    } finally {
      delete w.Capacitor;
      useSettingsStore.setState({ dataSaver: false });
    }
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['/api/youtube/stream/abcdefghijk?quality=low', '/api/uploads/u1/stream']);
  });

  it('with Data saver off, the request is exactly as before', async () => {
    await downloadPlaylist(PL, [YT]);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['/api/youtube/stream/a1']);
  });

  it('forgets the local URLs of a removed download', async () => {
    await downloadPlaylist(PL, [YT]);

    await removeDownload('pl1');

    expect(useOfflineStore.getState().webFiles).toEqual({});
  });
});

describe('cancelDownload (Android app)', () => {
  afterEach(() => {
    delete (window as unknown as { Capacitor?: unknown }).Capacitor;
  });

  it('a cancel the app refuses is swallowed, not left as an unhandled error', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    (window as unknown as { Capacitor: unknown }).Capacitor = {
      Plugins: { EmberOffline: { cancel: () => Promise.reject(new Error('plugin gone')) } },
    };
    try {
      cancelDownload('pl1');
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

describe('downloadPlaylist, storage that will not open', () => {
  it('a download that fails before its first song does not stay "downloading" forever', async () => {
    // A private window: the browser has navigator.storage but refuses OPFS.
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { getDirectory: async () => { throw new DOMException('denied', 'SecurityError'); }, persist: async () => true },
    });

    await expect(downloadPlaylist(PL, [YT])).rejects.toThrow('denied');

    expect(useOfflineStore.getState().inFlight.pl1).toBeUndefined();
  });
});
