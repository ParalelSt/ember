import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { makeTrack } from '@/test-utils/fakeBackend';
import { useQueryLyrics, type LyricsResult } from './useLyrics';
import { NO_ANSWER_MESSAGE } from '@/lib/connectionBlip';
import { FakeDir } from '@/test-utils/fakeOpfs';
import { readSavedLyrics, saveLyrics } from '@/lib/offline/lyrics';
import { isLyricsNotSaved, LYRICS_NOT_SAVED_MESSAGE } from '@/lib/lyrics/fetch';
import { resetConnectivityForTests } from '@/stores/useConnectivity';

/** The lyrics request carries the track's length (bughunt X9). */

const realFetch = globalThis.fetch;
const fetchSpy = vi.fn();

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  fetchSpy.mockReset();
  fetchSpy.mockResolvedValue(new Response(JSON.stringify({ lyrics: null, source: 'none', url: null })));
  globalThis.fetch = fetchSpy as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('useQueryLyrics', () => {
  it('sends the track length with the lookup', async () => {
    renderHook(() => useQueryLyrics(makeTrack({ durationSec: 213 }), true), { wrapper });
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    const url = new URL(String(fetchSpy.mock.calls[0][0]), 'http://x');
    expect(url.searchParams.get('durationSec')).toBe('213');
  });

  it('a Wi-Fi sign-in page in place of the server says it cannot be reached, not a JSON parse error', async () => {
    fetchSpy.mockResolvedValue(new Response('<!DOCTYPE html><p>Sign in</p>', { status: 200, headers: { 'content-type': 'text/html' } }));
    const { result } = renderHook(() => useQueryLyrics(makeTrack(), true), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect((result.current.error as Error).message).toBe(NO_ANSWER_MESSAGE);
  });

  it("the Funnel's 502 while the server restarts says the same", async () => {
    fetchSpy.mockResolvedValue(new Response(null, { status: 502 }));
    const { result } = renderHook(() => useQueryLyrics(makeTrack(), true), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect((result.current.error as Error).message).toBe(NO_ANSWER_MESSAGE);
  });

  it("the server's limit (429) reads as unavailable for now, with no retry", async () => {
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ error: 'Slow down' }), { status: 429 }));
    const { result } = renderHook(() => useQueryLyrics(makeTrack(), true), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect((result.current.error as Error).message).toBe('Lyrics unavailable for now');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("the server's other refusals keep their sentence", async () => {
    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ error: 'Nope' }), { status: 400 }));
    const { result } = renderHook(() => useQueryLyrics(makeTrack(), true), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect((result.current.error as Error).message).toBe('Nope');
  });
});

/** Lyrics saved with a download (lib/offline/lyrics) answer first, online
 *  or not; and the next song's lyrics are fetched ahead once. */
describe('useQueryLyrics: saved copies and the next song', () => {
  const SAVED: LyricsResult = { lyrics: 'saved words', source: 'lrclib', url: null, synced: [{ time: 1, text: 'saved words' }] };
  const NETWORK = { lyrics: 'network words', source: 'lrclib', url: null };
  let root: FakeDir;
  let client: QueryClient;
  const own = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const lookups = () => fetchSpy.mock.calls.map((c) => new URL(String(c[0]), 'http://x').searchParams.get('title'));

  beforeEach(() => {
    root = new FakeDir();
    Object.defineProperty(navigator, 'storage', { configurable: true, value: { getDirectory: async () => root } });
    vi.stubGlobal('FileSystemFileHandle', class { createWritable() {} });
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    fetchSpy.mockImplementation(async () => new Response(JSON.stringify(NETWORK)));
    resetConnectivityForTests('online');
  });
  afterEach(() => {
    delete (navigator as unknown as { storage?: unknown }).storage;
    vi.unstubAllGlobals();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    resetConnectivityForTests('online');
  });

  it('online, a saved copy answers without asking the server', async () => {
    const t = makeTrack({ id: 'youtube:s1' });
    await saveLyrics(t.id, SAVED);
    const { result } = renderHook(() => useQueryLyrics(t, true), { wrapper: own });
    await waitFor(() => expect(result.current.data).toEqual(SAVED));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('offline, the saved copy still answers', async () => {
    resetConnectivityForTests('offline');
    const t = makeTrack({ id: 'youtube:s2' });
    await saveLyrics(t.id, SAVED);
    const { result } = renderHook(() => useQueryLyrics(t, true), { wrapper: own });
    await waitFor(() => expect(result.current.data).toEqual(SAVED));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('offline with nothing saved: the calm "not saved yet" note, no request', async () => {
    resetConnectivityForTests('offline');
    const { result } = renderHook(() => useQueryLyrics(makeTrack({ id: 'youtube:s3' }), true), { wrapper: own });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(isLyricsNotSaved(result.current.error)).toBe(true);
    expect((result.current.error as Error).message).toBe(LYRICS_NOT_SAVED_MESSAGE);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a saved "no lyrics" is asked again online, and words found since replace it', async () => {
    const t = makeTrack({ id: 'youtube:s4' });
    await saveLyrics(t.id, { lyrics: null, source: 'none', url: null });
    const { result } = renderHook(() => useQueryLyrics(t, true), { wrapper: own });
    await waitFor(() => expect(result.current.data).toEqual(NETWORK));
    await waitFor(async () => expect(await readSavedLyrics(t.id)).toEqual(NETWORK));
  });

  it('fetches the next song once the current one is in, exactly once', async () => {
    const cur = makeTrack({ id: 'youtube:n1', title: 'Current' });
    const next = makeTrack({ id: 'youtube:n2', title: 'Next' });
    const { result, rerender } = renderHook(() => useQueryLyrics(cur, true, next), { wrapper: own });
    await waitFor(() => expect(result.current.data).toEqual(NETWORK));
    await waitFor(() => expect(client.getQueryData(['lyrics', 'v2', next.id])).toEqual(NETWORK));
    rerender();
    rerender();
    await new Promise((r) => setTimeout(r, 20));
    expect(lookups()).toEqual(['Current', 'Next']);
  });

  it('does not fetch the next song when it is already cached, or while offline', async () => {
    const cur = makeTrack({ id: 'youtube:n3', title: 'Current' });
    const cached = makeTrack({ id: 'youtube:n4', title: 'Cached' });
    client.setQueryData(['lyrics', 'v2', cached.id], NETWORK);
    const first = renderHook(() => useQueryLyrics(cur, true, cached), { wrapper: own });
    await waitFor(() => expect(first.result.current.data).toEqual(NETWORK));
    await new Promise((r) => setTimeout(r, 20));
    expect(lookups()).toEqual(['Current']);

    resetConnectivityForTests('offline');
    const cur2 = makeTrack({ id: 'youtube:n5', title: 'Offline current' });
    await saveLyrics(cur2.id, SAVED);
    const next = makeTrack({ id: 'youtube:n6', title: 'Offline next' });
    const second = renderHook(() => useQueryLyrics(cur2, true, next), { wrapper: own });
    await waitFor(() => expect(second.result.current.data).toEqual(SAVED));
    await new Promise((r) => setTimeout(r, 20));
    expect(lookups()).toEqual(['Current']);
    expect(client.getQueryState(['lyrics', 'v2', next.id])).toBeUndefined();
  });

  it('a hook without a next song (the lyrics view) prefetches nothing', async () => {
    const { result } = renderHook(() => useQueryLyrics(makeTrack({ id: 'youtube:n7', title: 'Solo' }), true), { wrapper: own });
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(lookups()).toEqual(['Solo']);
  });
});
