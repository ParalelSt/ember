import { describe, it, expect, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { Track } from '@/types/track';

const api = vi.hoisted(() => ({ clearRecentSearches: vi.fn() }));
vi.mock('@/lib/api', () => ({ api }));
vi.mock('@/components/providers/AuthProvider', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));

const { useExecuteClearRecentSearches, RECENT_SEARCHES_KEY } = await import('./useRecentSearches');

const tracks = [{ id: 'youtube:a1' }, { id: 'youtube:b2' }] as Track[];

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(RECENT_SEARCHES_KEY, tracks);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, ...renderHook(() => useExecuteClearRecentSearches(), { wrapper }) };
}

describe('useExecuteClearRecentSearches', () => {
  it('empties the list at once, before the server answers', async () => {
    let finish!: () => void;
    api.clearRecentSearches.mockReturnValue(new Promise<void>((r) => (finish = r)));
    const { client, result } = setup();
    act(() => result.current.mutate());
    await waitFor(() => expect(client.getQueryData(RECENT_SEARCHES_KEY)).toEqual([]));
    finish();
  });

  it('puts the list back when the call fails', async () => {
    api.clearRecentSearches.mockRejectedValue(new Error('boom'));
    const { client, result } = setup();
    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(client.getQueryData(RECENT_SEARCHES_KEY)).toEqual(tracks);
  });
});
