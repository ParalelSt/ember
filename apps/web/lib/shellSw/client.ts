import { logger } from '@/lib/logger/client';
import { nativePlatform } from '@/lib/playback/nativePlatform';
import { isShellWorker, workerBuild } from '@/lib/shellSw/purge';
import { usePlayerStore } from '@/stores/usePlayerStore';

/** The page's half of the Android app's offline shell: registers the shell
 *  service worker (public/shell-sw.js), obeys the host's kill switch
 *  (`shellSw` in GET /api/version) and tells the app what it needs for a
 *  cold start with no network (EmberApp.shellReady / shellBooted,
 *  EmberAppPlugin.kt, OfflineShell.kt):
 *
 *  - shellBooted(): this page started. The app waits up to 6 s for it after
 *    opening the cached shell offline, and shows offline.html without it.
 *  - shellReady({ buildId }): a complete snapshot exists (or none: null), so
 *    the app knows whether opening the server URL offline can work at all.
 *
 *  These names must match public/shell-sw/policy.js. */
export const SHELL_SCRIPT = '/shell-sw.js';
export const SHELL_CACHE_PREFIX = 'ember-shell-';
export const SHELL_MARKER_PATH = '/__complete__';
export const OFFLINE_HINT_PARAM = 'ember-offline';
/** What the worker posts to the pages when its snapshot is complete. */
export const SHELL_READY_MESSAGE = 'ember-shell-ready';

interface EmberAppShell {
  shellReady?: (o: { buildId: string | null }) => Promise<unknown>;
  shellBooted?: () => Promise<unknown>;
}
type CapWindow = { Capacitor?: { Plugins?: { EmberApp?: EmberAppShell } } };

function plugin(): EmberAppShell | null {
  if (nativePlatform() !== 'android') return null;
  return (window as unknown as CapWindow).Capacitor?.Plugins?.EmberApp ?? null;
}

/** Whether this page runs the shell worker: inside the Android app, in a
 *  production build that knows its build id. Development chunks are not
 *  content hashed, so a cache-first worker there would serve stale code
 *  after every edit. Browsers and the other apps keep the plain wipe of
 *  RegisterSW (the browser comes later, see the plan's slice 7). */
export function shellSwWanted(env: { nodeEnv?: string; buildId?: string } = {
  nodeEnv: process.env.NODE_ENV,
  buildId: process.env.NEXT_PUBLIC_BUILD_ID,
}): boolean {
  if (env.nodeEnv !== 'production' || !env.buildId) return false;
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return false;
  return nativePlatform() === 'android';
}

export function shellScriptUrl(buildId: string): string {
  return `${SHELL_SCRIPT}?build=${encodeURIComponent(buildId)}`;
}

/** A registration of the shell worker (any of its versions), as opposed to
 *  the retired /sw.js or anything else. */
export function isShellRegistration(reg: Pick<ServiceWorkerRegistration, 'active' | 'waiting' | 'installing'>): boolean {
  return [reg.active, reg.waiting, reg.installing].some(isShellWorker);
}

/** The address without the app's offline hint, or null when it has none.
 *  The hint only tells the worker to skip the network for this one load; a
 *  page that kept it would carry it into every reload and shared link. */
export function withoutOfflineHint(href: string): string | null {
  const url = new URL(href);
  if (!url.searchParams.has(OFFLINE_HINT_PARAM)) return null;
  url.searchParams.delete(OFFLINE_HINT_PARAM);
  return url.pathname + url.search + url.hash;
}

export interface SnapshotInfo {
  buildId: string;
  completedAt: number;
}

/** Every complete snapshot (its marker present), read straight from Cache
 *  Storage: what the worker would serve from. */
export async function completeSnapshots(store: CacheStorage = caches): Promise<SnapshotInfo[]> {
  const out: SnapshotInfo[] = [];
  for (const name of await store.keys()) {
    if (!name.startsWith(SHELL_CACHE_PREFIX) || name.length === SHELL_CACHE_PREFIX.length) continue;
    const marker = await (await store.open(name)).match(SHELL_MARKER_PATH);
    if (!marker) continue;
    let completedAt = 0;
    try {
      completedAt = Number((await marker.json())?.completedAt) || 0;
    } catch {
      // A marker that does not parse still marks a complete snapshot.
    }
    out.push({ buildId: name.slice(SHELL_CACHE_PREFIX.length), completedAt });
  }
  return out;
}

export function newestSnapshot(list: SnapshotInfo[]): string | null {
  let best: SnapshotInfo | null = null;
  for (const s of list) if (!best || s.completedAt > best.completedAt) best = s;
  return best?.buildId ?? null;
}

/** The host's switch: 'off' (drop the worker), 'on', or null when the
 *  server could not be asked (offline): then nothing changes. A server
 *  from before the switch says nothing, which means on. */
export async function readShellSwitch(fetchImpl: typeof fetch = fetch): Promise<'on' | 'off' | null> {
  try {
    const res = await fetchImpl('/api/version', { cache: 'no-store' });
    if (!res.ok) return null;
    const body = (await res.json()) as { shellSw?: unknown } | null;
    return body?.shellSw === 'off' ? 'off' : 'on';
  } catch {
    return null;
  }
}

async function tellNativeReady(buildId: string | null): Promise<void> {
  const p = plugin();
  if (typeof p?.shellReady !== 'function') return;
  try {
    await p.shellReady({ buildId });
  } catch {
    // An app from before the method, or a bridge hiccup: the app then
    // simply keeps offline.html as its offline start.
  }
}

/** Tells the app this page started (see the module comment). Never throws. */
export function tellNativeBooted(): void {
  const p = plugin();
  if (typeof p?.shellBooted !== 'function') return;
  p.shellBooted().catch(() => {});
}

/** Tells the app whether a complete snapshot exists for the shell worker to
 *  serve, and which. Only counts while the worker itself is registered: a
 *  snapshot with no worker serves nothing. */
export async function reportSnapshot(): Promise<string | null> {
  const regs = await navigator.serviceWorker.getRegistrations();
  const id = regs.some(isShellRegistration) ? newestSnapshot(await completeSnapshots()) : null;
  await tellNativeReady(id);
  return id;
}

/** Removes the shell worker and its snapshots (the kill switch), and tells
 *  the app there is nothing to open offline any more. */
export async function teardownShellSw(): Promise<void> {
  const regs = await navigator.serviceWorker.getRegistrations();
  await Promise.all(regs.filter(isShellRegistration).map((r) => r.unregister()));
  if (typeof caches !== 'undefined') {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith(SHELL_CACHE_PREFIX)).map((k) => caches.delete(k)));
  }
  await tellNativeReady(null);
}

/** Sign-out (or a session the server ended): the snapshots hold the
 *  account's pages, so they all go. Every shell worker is asked to purge
 *  (it carries on even when the page navigates away at once), the page
 *  removes the worker and the snapshots itself too, and the app forgets
 *  the snapshot so an offline cold start opens offline.html. The next
 *  signed-in start registers the worker again. Never throws. */
export async function purgeShellSw(): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  try {
    const controller = navigator.serviceWorker.controller;
    if (isShellWorker(controller)) controller!.postMessage({ type: 'purge' });
    const regs = await navigator.serviceWorker.getRegistrations();
    for (const reg of regs.filter(isShellRegistration)) {
      for (const w of [reg.active, reg.waiting, reg.installing]) if (w && w !== controller) w.postMessage({ type: 'purge' });
    }
    await teardownShellSw();
  } catch (e) {
    logger.warn('shell-sw', 'purge failed', { message: e instanceof Error ? e.message : String(e) });
  }
}

export { workerBuild };

/** Resolves once `w` has left the waiting state (it activates, or turns out
 *  redundant), or after `timeoutMs`. True when it moved on in time. */
function leftWaiting(w: ServiceWorker, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (w.state !== 'installed') {
      resolve(true);
      return;
    }
    const done = (ok: boolean) => {
      clearTimeout(timer);
      w.removeEventListener('statechange', onChange);
      resolve(ok);
    };
    const onChange = () => {
      if (w.state !== 'installed') done(true);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    w.addEventListener('statechange', onChange);
  });
}

/** A release reload (a required web update, or a tap on Update): a newer
 *  build's shell worker that already finished its snapshot and waits takes
 *  over first, so the page that comes back is served by it and offline
 *  serves its snapshot from now on, not one cold start later. The page is
 *  about to go, so nothing runs on under the new worker. True when a waiting
 *  worker was asked; it is given at most `timeoutMs` to take over. */
export async function activateWaitingShell(timeoutMs = 1500): Promise<boolean> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return false;
  try {
    const regs = await navigator.serviceWorker.getRegistrations();
    const waiting = regs.filter(isShellRegistration).map((r) => r.waiting).find((w) => isShellWorker(w));
    if (!waiting) return false;
    waiting.postMessage({ type: 'skipWaiting' });
    await leftWaiting(waiting, timeoutMs);
    return true;
  } catch {
    return false;
  }
}

/** Whether a page that just started may let this build's waiting worker take
 *  over now instead of at the next cold start. Only when all of these hold:
 *  - the waiting worker is this very page's build (its snapshot is complete,
 *    since a worker only gets to waiting after its install wrote the marker),
 *    so the page gets the worker that matches its own HTML;
 *  - the worker in charge is another build (else there is nothing to do);
 *  - nothing is playing (the conservative reading of "never swap under a
 *    running page": a page that just loaded and plays nothing has nothing
 *    in flight that the swap could touch).
 *  The old build's chunks stay served after the swap: the new worker looks
 *  in every kept snapshot, and activation keeps the previous one. */
export function mayTakeOverAtStart(
  reg: Pick<ServiceWorkerRegistration, 'active' | 'waiting'>,
  buildId: string,
  complete: readonly SnapshotInfo[],
  playing: boolean,
): boolean {
  if (!buildId || playing) return false;
  if (workerBuild(reg.waiting) !== buildId) return false;
  if (workerBuild(reg.active) === buildId) return false;
  return complete.some((s) => s.buildId === buildId);
}

async function takeOverAtStart(reg: ServiceWorkerRegistration | undefined, buildId: string): Promise<void> {
  if (!reg?.waiting) return;
  const playing = usePlayerStore.getState().isPlaying;
  if (!mayTakeOverAtStart(reg, buildId, await completeSnapshots(), playing)) return;
  reg.waiting.postMessage({ type: 'skipWaiting' });
  logger.breadcrumb('shell-sw', 'this build took over at start', { buildId });
}

/** Everything that is not the shell's: the retired /sw.js and whatever it
 *  left in Cache Storage. Same reasoning as RegisterSW's wipe, minus the
 *  shell. OPFS (pinned downloads, the auto cache) is never touched. */
export async function clearForeign(): Promise<void> {
  const regs = await navigator.serviceWorker.getRegistrations();
  await Promise.all(regs.filter((r) => !isShellRegistration(r)).map((r) => r.unregister()));
  if (typeof caches !== 'undefined') {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => !k.startsWith(SHELL_CACHE_PREFIX)).map((k) => caches.delete(k)));
  }
}

function stripOfflineHint(): void {
  const clean = withoutOfflineHint(window.location.href);
  if (clean !== null) window.history.replaceState(window.history.state, '', clean);
}

/** Everything the Android app's page does for the offline shell on start. */
export async function startShellSw(buildId: string = process.env.NEXT_PUBLIC_BUILD_ID ?? ''): Promise<void> {
  tellNativeBooted();
  stripOfflineHint();
  try {
    await clearForeign();
    navigator.serviceWorker.addEventListener('message', (e: MessageEvent) => {
      if ((e.data as { type?: unknown } | null)?.type === SHELL_READY_MESSAGE) void reportSnapshot().catch(() => {});
    });
    // Messages from a worker that does not control this page (the first
    // install) wait in a queue until this is called.
    navigator.serviceWorker.startMessages?.();
    await followSwitch(buildId, true);
  } catch (e) {
    logger.warn('shell-sw', 'setup failed', { message: e instanceof Error ? e.message : String(e) });
  }
}

/** Registers the worker for `buildId` when the host's switch is on (then
 *  reports the snapshot), removes it all when off, and only reports when
 *  the host could not be asked. */
async function followSwitch(buildId: string, atStart: boolean): Promise<void> {
  const sw = await readShellSwitch();
  if (sw === 'off') {
    await teardownShellSw();
    logger.breadcrumb('shell-sw', 'turned off by the host: worker and snapshots removed');
    return;
  }
  if (sw === 'on') {
    const reg = await navigator.serviceWorker.register(shellScriptUrl(buildId), { scope: '/', updateViaCache: 'none' });
    if (atStart) await takeOverAtStart(reg, buildId);
  }
  await reportSnapshot();
}

/** Someone signed in inside a page that was already running: the sign-in
 *  page moves on with router.push, so startShellSw does not run again, and
 *  a sign-out or an ended session had removed the worker. It is registered
 *  again here and builds a snapshot for the account now signed in (the
 *  listener startShellSw added reports it when done). Never throws. */
export async function resumeShellSw(buildId: string = process.env.NEXT_PUBLIC_BUILD_ID ?? ''): Promise<void> {
  try {
    await followSwitch(buildId, false);
  } catch (e) {
    logger.warn('shell-sw', 'resume failed', { message: e instanceof Error ? e.message : String(e) });
  }
}
