// Emergency KILL-SWITCH for the shell service worker (shell-sw.js).
//
// Served in place of /shell-sw.js when the host sets EMBER_SHELL_SW=off
// (proxy.ts). The browser re-fetches a worker's script on its own (the page
// registering it, a navigation), sees a different body, installs this one and
// activates it at once: it drops the shell snapshots, unregisters itself and
// reloads open pages so they run with no worker at all. It needs nothing from
// the page, so it works even when a broken page never gets to read the
// shellSw:"off" answer of /api/version.
//
// Modeled on public/sw.js, which retired the old worker the same way, with
// one difference: only Ember's own snapshot caches (ember-shell-*) go. It
// registers no fetch handler, so it never answers a request while alive.

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k.indexOf('ember-shell-') === 0).map((k) => caches.delete(k)));
    } catch {
      // No Cache API or already gone: nothing to clean up.
    }
    try {
      await self.registration.unregister();
    } catch {
      // Unregister can fail in odd states; the reload below still frees pages.
    }
    const clients = await self.clients.matchAll({ type: 'window' });
    for (const client of clients) {
      try {
        client.navigate(client.url);
      } catch {
        // A page that cannot be navigated is harmless.
      }
    }
  })());
});
