'use client';

import {
  QueryObserver,
  QueryClient,
  useQueries as useTanstackQueries,
  useQuery as useTanstackQuery,
  useQueryClient,
  type DefaultError,
  type QueryKey,
  type UseQueryOptions,
  type UseQueryResult,
} from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';

/** Ember's useQuery and useQueries: TanStack's, safe to hydrate.
 *
 *  The account's saved lists go back into the cache the moment the app
 *  starts (QueryPersistence), so they show at once. But Home streams in
 *  sections, and a section React matches to the server's HTML after that
 *  would render the saved lists where the server rendered "loading" (React
 *  #418, 2026-12-18). So while a component hydrates, a query that already has
 *  data answers what the server answered (the same query with an empty
 *  cache); the next render, right after, shows the data. A component that
 *  is not hydrating (any later render, any client navigation) is untouched.
 *  Import these, never the TanStack ones (lint enforces it). */

const noSubscribe = () => () => {};

/** True while React matches this component to the server's HTML (and on the
 *  server itself); false on every other render. */
export function useHydrating(): boolean {
  return useSyncExternalStore(noSubscribe, () => false, () => true);
}

/** The server never has data, so its render is this query on an empty
 *  cache. Built with the real client's defaults, so status and fetch status
 *  come out as the server worked them out. */
let empty: QueryClient | null = null;
function asServerSaw<T>(client: QueryClient, options: object): T {
  empty ??= new QueryClient();
  const defaulted = client.defaultQueryOptions(options as never);
  // As TanStack's own hook does on every render: the first result already
  // says "fetching" when a fetch is about to start.
  defaulted._optimisticResults = 'optimistic';
  return new QueryObserver(empty, defaulted).getOptimisticResult(defaulted) as T;
}

export function useQuery<TQueryFnData = unknown, TError = DefaultError, TData = TQueryFnData, TQueryKey extends QueryKey = QueryKey>(
  options: UseQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
): UseQueryResult<TData, TError> {
  const client = useQueryClient();
  const hydrating = useHydrating();
  const result = useTanstackQuery(options);
  if (hydrating && result.data !== undefined) return asServerSaw<UseQueryResult<TData, TError>>(client, options);
  return result;
}

export const useQueries: typeof useTanstackQueries = ((options: { queries: readonly object[] }) => {
  const client = useQueryClient();
  const hydrating = useHydrating();
  const results = useTanstackQueries(options as never) as unknown as { data?: unknown }[];
  if (!hydrating || !results.some((r) => r.data !== undefined)) return results;
  return results.map((r, i) => (r.data === undefined ? r : asServerSaw(client, options.queries[i])));
}) as typeof useTanstackQueries;
