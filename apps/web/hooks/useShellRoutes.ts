'use client';

import { useEffect } from 'react';
import { useOnline } from '@/lib/useOnline';
import { shellSwWanted } from '@/lib/shellSw/client';
import { pinnedPlaylistRoutes, syncShellRoutes } from '@/lib/shellSw/routes';
import { useOfflineStore } from '@/stores/useOfflineStore';

/** Inside the Android app: whenever the downloads change while online, the
 *  shell worker saves each downloaded playlist's page, so it opens with no
 *  network (offline, the worker can only answer pages it has). */
export function useShellRoutes(): void {
  const online = useOnline();
  const routes = useOfflineStore((s) => pinnedPlaylistRoutes(s.pins.map((p) => p.id)).join('\n'));
  useEffect(() => {
    if (!online || !routes || !shellSwWanted()) return;
    syncShellRoutes(routes.split('\n'), navigator.serviceWorker?.controller);
  }, [online, routes]);
}
