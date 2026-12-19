/** The player's breadcrumbs for a report: a new queue (its kind and length,
 *  never its name), and every skip with why it happened. */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { useEffect } from 'react';
import { render, act } from '@testing-library/react';
import { PlayerProvider, usePlayer } from './PlayerProvider';
import { usePlayerStore } from '@/stores/usePlayerStore';
import { logger } from '@/lib/logger/client';
import { makeFakeBackend, makeTrack, type FakeBackend } from '@/test-utils/fakeBackend';
import type { AudioBackendEvents, LoadOptions } from '@/lib/playback/types';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
vi.mock('@/lib/api', () => ({ api: { getRecommended: vi.fn().mockResolvedValue({ tracks: [] }) }, apiUrl: (u: string) => u }));
vi.mock('@/lib/logger/client', () => ({
  logger: { boot: vi.fn(), setContext: vi.fn(), breadcrumb: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));
vi.mock('@/lib/playback/detectShell', () => ({ detectShell: () => 'web' }));
vi.mock('@/lib/playback/nativeBridge', () => ({ createNativeBackend: vi.fn(), nativeBackendReady: () => true }));
const engines = vi.hoisted(() => ({ web: [] as unknown[], events: null as AudioBackendEvents | null }));
vi.mock('@/lib/playback/webBackend', () => ({
  createWebBackend: (e: AudioBackendEvents) => {
    const b = makeFakeBackend();
    b.load = vi.fn((_url: string, opts: LoadOptions) => { if (opts.autoplay) b.play(); });
    engines.web.push(b);
    engines.events = e;
    return b;
  },
}));
vi.mock('@/components/providers/AuthProvider', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/hooks/useLibrary', () => ({
  useQueryHistory: () => ({ data: [] }),
  useQueryLikes: () => ({ data: [] }),
  useExecuteRecordPlay: () => ({ mutate: vi.fn() }),
}));
vi.mock('@/hooks/useLyrics', () => ({ useQueryLyrics: () => ({ data: undefined }) }));
vi.mock('@/hooks/player/useAvailabilityProbe', () => ({ useAvailabilityProbe: () => vi.fn() }));
vi.mock('@/hooks/player/useDiscordPresence', () => ({ useDiscordPresence: vi.fn() }));
vi.mock('@/hooks/player/useKeyboardShortcuts', () => ({ useKeyboardShortcuts: vi.fn() }));

const mk = (c: string) => makeTrack({ title: `Song ${c}`, artist: `Artist ${c}`, id: `youtube:${c}`, sourceId: c.padEnd(11, c), streamUrl: `/s/${c}`, durationSec: 200 });
const LIST = ['a', 'b', 'c', 'd'].map(mk);
const CTX = { type: 'playlist', playlistId: 'p1', playlistName: 'Very private name' } as const;

const grabbed: { controls: ReturnType<typeof usePlayer> | null } = { controls: null };
function Grab() {
  const controls = usePlayer();
  useEffect(() => { grabbed.controls = controls; });
  return null;
}
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const crumbs = (message: string) => vi.mocked(logger.breadcrumb).mock.calls.filter((c) => c[1] === message).map((c) => c[2]);

beforeEach(() => {
  engines.web = [];
  vi.mocked(logger.breadcrumb).mockClear();
  usePlayerStore.setState({
    queue: [], index: 0, position: 0, isPlaying: false, duration: 200,
    context: null, loopMode: 'off', baseCount: 0, shuffle: false, orderBackup: null, radioHeldFor: null,
  });
});

describe('player breadcrumbs', () => {
  it('a new queue says its kind and length; a tap within it is no new queue', async () => {
    render(<PlayerProvider><Grab /></PlayerProvider>);
    act(() => grabbed.controls!.playTrack(LIST[1], LIST, CTX));
    await flush();
    act(() => grabbed.controls!.playTrack(LIST[2], LIST, CTX));
    await flush();
    expect(crumbs('queue replaced')).toEqual([{ context: 'playlist', length: 4, at: 1 }]);
    expect(JSON.stringify(vi.mocked(logger.breadcrumb).mock.calls)).not.toContain('Very private');
  });

  it('skips by the listener, the media keys and the song ending each carry their reason', async () => {
    render(<PlayerProvider><Grab /></PlayerProvider>);
    act(() => grabbed.controls!.playTrack(LIST[0], LIST, CTX));
    await flush();
    act(() => grabbed.controls!.next());
    await flush();
    act(() => grabbed.controls!.prev());
    await flush();
    const b = engines.web.at(-1) as FakeBackend;
    act(() => b.remote!.next());
    await flush();
    usePlayerStore.setState({ position: 200, duration: 200 });
    act(() => engines.events!.onEnded());
    await flush();
    expect([...crumbs('skip next'), ...crumbs('skip previous')]).toEqual([
      { reason: 'user', trackId: 'youtube:a' },
      { reason: 'user', via: 'media', trackId: expect.any(String) },
      { reason: 'auto', trackId: expect.any(String) },
      { reason: 'user', trackId: 'youtube:b' },
    ]);
  });
});
