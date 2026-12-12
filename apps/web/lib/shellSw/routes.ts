'use client';

import { refFromPinId } from '@/lib/collections';

/** What was last asked of which worker: `<worker script URL>|<routes>`. A
 *  new build's worker has a new snapshot, so it is asked again. */
export const SHELL_ROUTES_KEY = 'ember.shell.routes';

/** Same rule as the worker's (public/shell-sw/policy.js PLAYLIST_ROUTE). */
const PLAYLIST_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The page of every downloaded playlist, sorted (Liked songs and the other
 *  system lists are among the pages the worker always keeps). */
export function pinnedPlaylistRoutes(pinIds: readonly string[]): string[] {
  const routes = new Set<string>();
  for (const id of pinIds) {
    const ref = refFromPinId(id);
    if (ref.kind === 'playlist' && PLAYLIST_ID.test(ref.id)) routes.add(`/playlist/${ref.id}`);
  }
  return [...routes].sort();
}

/** Asks the controlling shell worker to keep these pages in its snapshot
 *  (its `cacheRoutes` message), unless it was already asked for exactly
 *  these. True when it was asked now. One request per page, by the worker,
 *  and only when the downloads change or a new build's worker takes over. */
export function syncShellRoutes(
  routes: string[],
  controller: Pick<ServiceWorker, 'scriptURL' | 'postMessage'> | null | undefined,
  storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage,
): boolean {
  if (!controller || routes.length === 0) return false;
  const key = `${controller.scriptURL}|${routes.join(',')}`;
  try {
    if (storage.getItem(SHELL_ROUTES_KEY) === key) return false;
  } catch {
    /* no storage: ask */
  }
  controller.postMessage({ type: 'cacheRoutes', routes });
  try {
    storage.setItem(SHELL_ROUTES_KEY, key);
  } catch {
    /* asked again next time */
  }
  return true;
}
