import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useOfflineStore } from '@/stores/useOfflineStore';

const manifests = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock('@/lib/offline', () => ({ readOfflineManifests: async () => manifests.list }));

const { browserSource, nativeSource, offlineSource } = await import('./source');

type Plugin = { status: () => Promise<unknown>; tracks?: (o: { id: string }) => Promise<unknown> };
function withPlugin(p: Plugin | null) {
  (window as unknown as { Capacitor?: unknown }).Capacitor = p ? { Plugins: { EmberOffline: p } } : undefined;
}

const pin = { id: 'liked', name: 'Liked songs', total: 3, done: 2, failed: 0, downloading: false, trackIds: ['youtube:a', 'youtube:b', 'youtube:c'] };

beforeEach(() => {
  manifests.list = [];
  useOfflineStore.setState({ pins: [], trackFiles: {}, webFiles: {} });
});
afterEach(() => withPlugin(null));

describe('offlineSource', () => {
  it('is the Android source with the plugin, browser storage without', () => {
    expect(offlineSource()).toBe(browserSource);
    withPlugin({ status: async () => ({ pins: [] }) });
    expect(offlineSource()).toBe(nativeSource);
  });
});

describe('nativeSource (EmberOffline)', () => {
  it('collections() are the pins status() reports', async () => {
    withPlugin({ status: async () => ({ pins: [pin], trackFiles: {}, totalBytes: 0 }) });
    expect(await nativeSource.collections()).toEqual([
      { id: 'liked', name: 'Liked songs', total: 3, done: 2, trackIds: pin.trackIds },
    ]);
  });

  it('collections() fall back to the last reported pins when status() is refused', async () => {
    withPlugin({ status: async () => { throw new Error('bridge'); } });
    useOfflineStore.setState({ pins: [pin] });
    expect((await nativeSource.collections()).map((c) => c.id)).toEqual(['liked']);
  });

  it('tracks(pinId) maps the stored JSON of that pin, in pin order', async () => {
    const tracks = vi.fn(async ({ id }: { id: string }) => ({
      tracks: id === 'liked' ? [{ id: 'youtube:a', title: 'A', addedAt: 'x' }, { id: 'youtube:b', title: 'B' }] : [],
    }));
    withPlugin({ status: async () => ({ pins: [] }), tracks });
    expect((await nativeSource.tracks('liked')).map((t) => [t.id, t.title])).toEqual([['youtube:a', 'A'], ['youtube:b', 'B']]);
    expect(tracks).toHaveBeenCalledWith({ id: 'liked' });
  });

  it('tracks(pinId) is empty for an unknown pin or an app without the method', async () => {
    withPlugin({ status: async () => ({ pins: [] }), tracks: async () => { throw new Error('no such pin'); } });
    expect(await nativeSource.tracks('nope')).toEqual([]);
    withPlugin({ status: async () => ({ pins: [] }) });
    expect(await nativeSource.tracks('liked')).toEqual([]);
  });

  it('isLocal(trackId) is a downloaded file, native or browser storage', () => {
    useOfflineStore.setState({ trackFiles: { 'youtube:a': '/data/a.m4a' }, webFiles: { 'youtube:w': 'blob:x' } });
    expect(nativeSource.isLocal('youtube:a')).toBe(true);
    expect(browserSource.isLocal('youtube:w')).toBe(true);
    expect(nativeSource.isLocal('youtube:b')).toBe(false);
  });
});

describe('browserSource (OPFS manifests)', () => {
  const manifest = {
    schemaVersion: 1, playlistId: 'p1', name: 'Road trip', artworkFile: null, downloadedAt: '',
    tracks: [{ id: 'youtube:v1', sourceId: 'v1', title: 'One', artist: 'X', artistId: null, album: null, durationSec: 60, audioFile: 'audio/x', artFile: null, bytesAudio: 1, bytesArt: 0 }],
  };

  it('collections() list the saved playlists', async () => {
    manifests.list = [manifest];
    expect(await browserSource.collections()).toEqual([{ id: 'p1', name: 'Road trip', total: 1, done: 1, trackIds: ['youtube:v1'] }]);
  });

  it('tracks(pinId) maps one manifest; empty when it is not saved', async () => {
    manifests.list = [manifest];
    expect((await browserSource.tracks('p1')).map((t) => t.title)).toEqual(['One']);
    expect(await browserSource.tracks('p2')).toEqual([]);
  });
});

it('counts whole cached songs alongside pins until eviction', async () => {
  const { useAutoCacheStore } = await import('@/stores/useAutoCacheStore');
  useAutoCacheStore.setState({ cachedIds: new Set(['c']) });
  expect(nativeSource.isLocal('c')).toBe(true);
  expect(browserSource.isLocal('c')).toBe(true);
  useAutoCacheStore.setState({ cachedIds: new Set() });
  expect(nativeSource.isLocal('c')).toBe(false);
});
