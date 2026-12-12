'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { useAuth } from '@/components/providers/AuthProvider';
import { restoreQueryCache, saveQueryCache } from '@/lib/query/persist';
import { isOnlineNow } from '@/stores/useConnectivity';

const SAVE_DELAY_MS = 2_000;

/** Keeps the signed-in account's small lists (library, likes, opened
 *  playlists, Home shelves) on the device between launches. Restores after
 *  hydration, so the server render and the first client render agree, and
 *  before the first paint, so the cached lists show at once while they
 *  refresh. Offline (the Android app's start with no network), the lists an
 *  offline start needs are restored whatever their age. Saves while online
 *  only (offline nothing new arrives), a moment after a change, and at once
 *  when the page is hidden or left. The one shared query client stays
 *  mounted: an account switch resets it instead of remounting the app
 *  (which would stop the player). Sign-out also reloads the page. */
export function QueryPersistence() {
  const client = useQueryClient();
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const prev = useRef<string | null | undefined>(undefined);

  useLayoutEffect(() => {
    const before = prev.current;
    prev.current = userId;
    if (before !== undefined && before !== userId) {
      // Drop the other account's lists; the ones on screen reset in place so
      // their observers keep working, then refetch as the new account.
      client.removeQueries({ type: 'inactive' });
      void client.resetQueries();
    }
    if (userId) restoreQueryCache(client, userId, { offline: !isOnlineNow() });
  }, [client, userId]);

  useEffect(() => {
    if (!userId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      if (isOnlineNow()) saveQueryCache(client, userId);
    };
    const save = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, SAVE_DELAY_MS);
    };
    const onVisibility = () => { if (document.visibilityState === 'hidden') flush(); };
    const unsubscribe = client.getQueryCache().subscribe(save);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      unsubscribe();
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
      if (timer) clearTimeout(timer);
    };
  }, [client, userId]);

  return null;
}
