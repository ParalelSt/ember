/** Messages the page posts to the shell service worker (public/shell-sw.js)
 *  about its snapshots. No imports on purpose: lib/chunkReload calls this,
 *  and the logger loads chunkReload, so anything heavier would make a cycle.
 *
 *  - `{ type: 'purge' }`: every snapshot goes, and the worker unregisters
 *    itself (sign-out: the cached pages hold the account). The next
 *    signed-in start registers it again and builds a fresh snapshot.
 *  - `{ type: 'purge', buildId, url }`: a page of that build could not load
 *    the static file `url`. The worker checks its snapshot: one that holds
 *    the file is fine (the failure was elsewhere), one that lacks it is
 *    built again (its own build) or dropped (another build). */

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

/** The build a shell worker was registered for (its ?build=), or null. */
export function workerBuild(w: Pick<ServiceWorker, 'scriptURL'> | null | undefined): string | null {
  if (!isShellWorker(w)) return null;
  return new URL(w!.scriptURL).searchParams.get('build');
}

/** The static file a chunk failure names: webpack's `request`, or the
 *  address in the message (webpack's "(error: <url>)", the browsers'
 *  "Failed to fetch dynamically imported module: <url>"). Null when there
 *  is none: then nothing is asked of the worker. */
export function failedChunkUrl(err: unknown, message?: string): string | null {
  const request = (err as { request?: unknown } | null)?.request;
  if (typeof request === 'string' && request.includes('/_next/static/')) return request;
  const text = message ?? (err instanceof Error ? err.message : typeof err === 'string' ? err : '');
  const m = /(?:https?:\/\/[^\s/]+)?\/_next\/static\/\S+/.exec(text);
  if (!m) return null;
  // Route groups put brackets in the name ("app/(app)/..."); a closing one
  // with no opening one is the message's own "(error: <url>)".
  let url = m[0];
  const count = (c: string) => url.split(c).length - 1;
  while (url.endsWith(')') && count(')') > count('(')) url = url.slice(0, -1);
  return url;
}

/** Asks the shell worker that controls this page to check this build's
 *  snapshot for the file that failed (see the module comment).
 *  Synchronous, so it is sent before a reload that follows at once; the
 *  worker finishes the work on its own. Only asked of a worker of this very
 *  build: an older worker's purge ignored the build and wiped every
 *  snapshot. True when it was asked. */
export function purgeShellBuild(url: string | null, buildId: string | undefined = process.env.NEXT_PUBLIC_BUILD_ID): boolean {
  if (!buildId || !url || typeof navigator === 'undefined') return false;
  const controller = navigator.serviceWorker?.controller;
  if (workerBuild(controller) !== buildId) return false;
  try {
    controller!.postMessage({ type: 'purge', buildId, url });
    return true;
  } catch {
    return false;
  }
}
