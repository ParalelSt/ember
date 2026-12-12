/** Messages the page posts to the shell service worker (public/shell-sw.js)
 *  to forget snapshots. No imports on purpose: lib/chunkReload calls this,
 *  and the logger loads chunkReload, so anything heavier would make a cycle.
 *
 *  - `{ type: 'purge' }`: every snapshot goes, and the worker unregisters
 *    itself (sign-out: the cached pages hold the account). The next signed-in
 *    start registers it again and builds a fresh snapshot.
 *  - `{ type: 'purge', buildId }`: only that build's snapshot goes (a page of
 *    that build could not load one of its chunks, so its snapshot cannot be
 *    trusted). The worker stays, and offline falls back to the previous
 *    complete snapshot, if one is kept. */

/** Must match SHELL_SCRIPT in lib/shellSw/client.ts. */
const SHELL_PATH = '/shell-sw.js';

export function isShellWorker(w: Pick<ServiceWorker, 'scriptURL'> | null | undefined): boolean {
  if (!w) return false;
  try {
    return new URL(w.scriptURL).pathname === SHELL_PATH;
  } catch {
    return false;
  }
}

/** Asks the shell worker that controls this page to drop one build's
 *  snapshot. Synchronous, so it is sent before a reload that follows at
 *  once; the worker finishes the work on its own. True when it was asked. */
export function purgeShellBuild(buildId: string | undefined = process.env.NEXT_PUBLIC_BUILD_ID): boolean {
  if (!buildId || typeof navigator === 'undefined') return false;
  const controller = navigator.serviceWorker?.controller;
  if (!isShellWorker(controller)) return false;
  try {
    controller!.postMessage({ type: 'purge', buildId });
    return true;
  } catch {
    return false;
  }
}
