import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useOfflineStore } from '@/stores/useOfflineStore';
import type { Track } from '@/types/track';

const toasts = vi.hoisted(() => ({ plain: vi.fn(), success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast: Object.assign(toasts.plain, { success: toasts.success, error: toasts.error }) }));
vi.mock('@/components/providers/AuthProvider', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));

import { useSaveSongFile } from './useSaveSongFile';

const track = {
  id: 'youtube:abcdefghijk', source: 'youtube', sourceId: 'abcdefghijk', title: 'Song', artist: 'A',
  artistId: null, album: null, albumId: null, durationSec: 1, artworkUrl: null, streamUrl: '/s',
} as Track;

type W = Window & { Capacitor?: unknown; __TAURI_INTERNALS__?: unknown };
const w = window as W;
const android = (methods: Record<string, unknown>) => {
  w.Capacitor = { isNativePlatform: () => true, Plugins: { EmberOffline: { status: vi.fn(), ...methods } } };
};
const labels = () => renderHook(() => useSaveSongFile(track)).result.current.map((i) => i.label);

beforeEach(() => {
  useOfflineStore.setState({ saved: [], savedReady: false, saveAsReady: false });
  Object.values(toasts).forEach((t) => t.mockReset());
});
afterEach(() => {
  delete w.Capacitor;
  delete w.__TAURI_INTERNALS__;
  vi.unstubAllGlobals();
});

describe('useSaveSongFile: what each device offers', () => {
  it('a browser: Download file only', () => {
    expect(labels()).toEqual(['Download file']);
  });

  it('Android: both, an APK from before Download file only Save song file, an older one nothing', () => {
    android({ save: vi.fn(), saveAs: vi.fn() });
    expect(labels()).toEqual(['Download file', 'Save song file']);
    android({ save: vi.fn() });
    expect(labels()).toEqual(['Save song file']);
    android({});
    expect(labels()).toEqual([]);
  });

  it('desktop: both once the shell answered, an older build only what it has', () => {
    w.__TAURI_INTERNALS__ = {};
    expect(labels()).toEqual([]);
    useOfflineStore.setState({ savedReady: true });
    expect(labels()).toEqual(['Save song file']);
    const { result } = renderHook(() => useSaveSongFile(track));
    act(() => useOfflineStore.setState({ saveAsReady: true }));
    expect(result.current.map((i) => i.label)).toEqual(['Download file', 'Save song file']);
  });

  it('the iPhone app: nothing', () => {
    w.Capacitor = { isNativePlatform: () => true, Plugins: {} };
    expect(labels()).toEqual([]);
  });
});

describe('useSaveSongFile: Download file in an app', () => {
  const download = (saveAs: () => Promise<unknown>, answer = Response.json({ status: 'ready' })) => {
    android({ save: vi.fn(), saveAs });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => answer));
    renderHook(() => useSaveSongFile(track)).result.current[0].onSelect();
    expect(toasts.plain).toHaveBeenCalledExactlyOnceWith('Preparing "Song" for download');
  };

  it('says it is saved', async () => {
    download(async () => ({ saved: true, name: 'A - Song.m4a' }));
    await vi.waitFor(() => expect(toasts.success).toHaveBeenCalledExactlyOnceWith('Saved "Song"'));
  });

  it('says nothing when the user closes the Save window', async () => {
    const saveAs = vi.fn(async () => ({ cancelled: true }));
    download(saveAs);
    await vi.waitFor(() => expect(saveAs).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(toasts.success).not.toHaveBeenCalled();
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it('says why when the host refuses, without opening the window', async () => {
    const saveAs = vi.fn(async () => ({ saved: true }));
    download(saveAs, Response.json({ error: 'x' }, { status: 401 }));
    await vi.waitFor(() => expect(toasts.error).toHaveBeenCalledWith('Sign in again to save songs.'));
    expect(saveAs).not.toHaveBeenCalled();
  });
});
