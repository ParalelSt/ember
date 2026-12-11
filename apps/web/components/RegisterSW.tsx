'use client';

import { useEffect } from 'react';
import { shellSwWanted, startShellSw } from '@/lib/shellSw/client';

/** Service workers on this page. Renders nothing.
 *
 *  Inside the Android app (production builds) this runs the offline shell:
 *  the shell worker (public/shell-sw.js) keeps a snapshot of the current
 *  build so the app opens its real UI with no network (lib/shellSw/client.ts).
 *  It clears everything else, as below, but keeps the shell's own worker and
 *  its ember-shell-* caches.
 *
 *  Everywhere else it evicts any previously-registered service worker. Ember
 *  used to register `/sw.js` for PWA install + offline playback, but a
 *  caching SW repeatedly served stale / broken assets after rebuilds
 *  (vanishing icons and images). The shipped `/sw.js` is now a kill-switch
 *  that self-unregisters; this belt-and-suspenders also unregisters directly
 *  (covers browsers whose old SW hasn't picked up the new script yet) and
 *  clears any leftover caches so assets always come straight from the
 *  network.
 *
 *  Only Cache Storage (`caches`) and service workers are cleared. The Origin
 *  Private File System (`navigator.storage.getDirectory()`) holds pinned
 *  downloads (lib/offline.ts) and the auto cache of upcoming songs
 *  (lib/autoCache/opfsAdapter.ts), and must never join this wipe: it is the
 *  music that keeps playing offline. Audio cannot live in Cache Storage for
 *  the same reason, since this component empties it on every start. */
export function RegisterSW() {
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    if (shellSwWanted()) {
      void startShellSw();
      return;
    }
    void (async () => {
      try {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister()));
        if ('caches' in window) {
          const keys = await caches.keys();
          await Promise.all(keys.map((k) => caches.delete(k)));
        }
      } catch (e) {
        console.warn('[ember] service worker cleanup failed', e);
      }
    })();
  }, []);
  return null;
}
