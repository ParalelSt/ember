'use client';

import { useQuery } from '@/hooks/useHydrationSafeQuery';
import { offlineSource, type OfflineCollection } from '@/lib/offline/source';
import { useOnline } from '@/lib/useOnline';
import { useOfflineStore } from '@/stores/useOfflineStore';
import type { CollectionTrack } from '@/types/track';

/** Query keys of the offline fallbacks. Never persisted (lib/query/persist
 *  does not list them): they read the device, which is there anyway. */
export const OFFLINE_QK = {
  pinTracks: (pinId: string, sig: string) => ['offline-pin', pinId, sig] as const,
  collections: (sig: string) => ['offline-collections', sig] as const,
};

/** Whether this collection is downloaded here (or downloading): the Android
 *  app's pins, or a finished browser-storage download. */
export function usePinned(pinId: string): boolean {
  return useOfflineStore((s) => s.pins.some((p) => p.id === pinId) || s.downloaded.includes(pinId));
}

/** Changes whenever a pin's songs or their files do, so the fallback reads
 *  the device again. */
function usePinSignature(pinId: string): string {
  return useOfflineStore((s) => {
    const p = s.pins.find((x) => x.id === pinId);
    return p ? `${p.trackIds.length}:${p.done}` : s.downloaded.includes(pinId) ? 'web' : 'none';
  });
}

/** A downloaded collection's songs, read from the device, while `enabled`.
 *  Runs with no connection (networkMode always): it never asks the server. */
export function useOfflinePinTracks(pinId: string, enabled: boolean): CollectionTrack[] | undefined {
  const sig = usePinSignature(pinId);
  return useQuery({
    queryKey: OFFLINE_QK.pinTracks(pinId, sig),
    queryFn: () => offlineSource().tracks(pinId),
    enabled,
    networkMode: 'always',
    staleTime: Infinity,
    retry: false,
  }).data;
}

/** Every downloaded collection, read from the device, while `enabled`. */
export function useOfflineCollections(enabled: boolean): OfflineCollection[] | undefined {
  const sig = useOfflineStore((s) => s.pins.map((p) => `${p.id}:${p.trackIds.length}`).join(',') + '|' + s.downloaded.join(','));
  return useQuery({
    queryKey: OFFLINE_QK.collections(sig),
    queryFn: () => offlineSource().collections(),
    enabled,
    networkMode: 'always',
    staleTime: Infinity,
    retry: false,
  }).data;
}

/** A query result showing `data` as if it had loaded: what a page renders
 *  offline when the query itself has nothing (it is paused, not failed). */
export function withOfflineData<R extends { data?: unknown }>(query: R, data: R['data'] | undefined): R {
  if (data === undefined) return query;
  return {
    ...query,
    data,
    status: 'success',
    isPending: false,
    isLoading: false,
    isSuccess: true,
    isError: false,
    isLoadingError: false,
    isRefetchError: false,
    error: null,
  };
}

/** Offline with nothing to show for this query (never loaded here, not in
 *  the saved lists): the device's copy of the collection instead, if it is
 *  downloaded. Online, or with data, the query is returned untouched. */
export function useOfflineFallback<R extends { data?: unknown }>(
  query: R,
  pinId: string,
  build: (tracks: CollectionTrack[]) => R['data'],
): R {
  const online = useOnline();
  const pinned = usePinned(pinId);
  const needed = !online && query.data === undefined && pinned;
  const tracks = useOfflinePinTracks(pinId, needed);
  if (!needed || !tracks) return query;
  return withOfflineData(query, build(tracks));
}
