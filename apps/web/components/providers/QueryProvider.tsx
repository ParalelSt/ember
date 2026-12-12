'use client';

import { MutationCache, QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { useLayoutEffect, useState, type ReactNode } from 'react';
import { bindQueryOnline, isOnlineNow } from '@/stores/useConnectivity';

/** One more try for a query that failed, unless the server refused it (a
 *  4xx, carried as `status` by lib/api): asked again a second later it says
 *  the same, and a rate-limited one (429) only meets the limit again. */
export function queryRetry(failureCount: number, error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === 'number' && status >= 400 && status < 500) return false;
  return failureCount < 1;
}

/** What an edit tried while Ember cannot be reached fails with. Pages show
 *  it in their own "Couldn't ..." toast. */
export const OFFLINE_EDIT_MESSAGE = "You're offline. Changes need a connection.";

export function isOfflineEditError(e: unknown): boolean {
  return (e as { offline?: unknown } | null)?.offline === true;
}

/** Edits (likes, playlist changes, anything that writes) are refused at
 *  once while not online. Paused, TanStack would send them later on its
 *  own, long after the listener moved on: queueing writes is out of scope.
 *  Every mutation in the app writes to the server, so the rule is global. */
export function refuseOfflineEdit(): void {
  if (!isOnlineNow()) throw Object.assign(new Error(OFFLINE_EDIT_MESSAGE), { offline: true });
}

export function QueryProvider({ children }: { children: ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        mutationCache: new MutationCache({ onMutate: refuseOfflineEdit }),
        defaultOptions: {
          queries: {
            staleTime: 30_000,
            refetchOnWindowFocus: false,
            retry: queryRetry,
          },
        },
      }),
  );
  // Queries pause while the app cannot reach Ember (stores/useConnectivity)
  // and resume when it can, instead of failing into "Couldn't load" states.
  // Bound after hydration, so a page that starts offline hydrates exactly as
  // the server rendered it (queries "fetching"), and in a layout effect,
  // which runs before any query subscribes (their effects are passive), so
  // nothing is fetched first.
  useLayoutEffect(() => bindQueryOnline(onlineManager), []);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
