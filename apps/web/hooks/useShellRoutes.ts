'use client';

import { useEffect, useState } from 'react';
import { useOnline } from '@/lib/useOnline';
import { shellSwWanted } from '@/lib/shellSw/client';
import { pinnedPlaylistRoutes, syncShellRoutes } from '@/lib/shellSw/routes';
import { useOfflineStore } from '@/stores/useOfflineStore';

/** Inside the Android app: whenever the downloads change while online, the
 *  shell worker saves each downloaded playlist's page, so it opens with no
 *  network (offline, the worker can only answer pages it has). A new build's
 *  worker that takes over while the page runs (at start, or before a release
 *  reload) has a snapshot without them, so it is asked too. */
export function useShellRoutes(): void {
  const online = useOnline();
  const routes = useOfflineStore((s) => pinnedPlaylistRoutes(s.pins.map((p) => p.id)).join('\n'));
  const [takeovers, setTakeovers] = useState(0);
  useEffect(() => {
    if (!shellSwWanted()) return;
    const sw = navigator.serviceWorker;
    const onChange = () => setTakeovers((n) => n + 1);
    sw.addEventListener('controllerchange', onChange);
    return () => sw.removeEventListener('controllerchange', onChange);
  }, []);
  useEffect(() => {
    if (!online || !routes || !shellSwWanted()) return;
    syncShellRoutes(routes.split('\n'), navigator.serviceWorker?.controller);
  }, [online, routes, takeovers]);
}
