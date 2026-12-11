import { logger } from '@/lib/logger/client';
import { nativePlatform } from '@/lib/playback/nativePlatform';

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
  return [reg.active, reg.waiting, reg.installing].some((w) => {
    if (!w) return false;
    try {
      return new URL(w.scriptURL).pathname === SHELL_SCRIPT;
    } catch {
      return false;
    }
  });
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
    const sw = await readShellSwitch();
    if (sw === 'off') {
      await teardownShellSw();
      logger.breadcrumb('shell-sw', 'turned off by the host: worker and snapshots removed');
      return;
    }
    if (sw === 'on') await navigator.serviceWorker.register(shellScriptUrl(buildId), { scope: '/', updateViaCache: 'none' });
    await reportSnapshot();
  } catch (e) {
    logger.warn('shell-sw', 'setup failed', { message: e instanceof Error ? e.message : String(e) });
  }
}
