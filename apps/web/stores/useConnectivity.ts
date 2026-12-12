'use client';

import { useSyncExternalStore } from 'react';
import { createStore } from 'zustand/vanilla';

/** Whether the app can reach Ember, for the UI and the query cache.
 *
 *  - `online`: nothing says otherwise (the optimistic default).
 *  - `offline`: the device has no connection (the browser's `offline`
 *    event, `navigator.onLine` still false after a settle, or a start the
 *    Android app hinted with `?ember-offline=1`).
 *  - `server-down`: the device is online but Ember does not answer (an api
 *    call got no answer and a ping to /api/version failed too).
 *
 *  Online, this costs nothing: no request of its own. It pings
 *  /api/version only after an api call failed, or while it is not online
 *  (to find out when it is again). The player keeps its own, finer rule
 *  for skipping songs (useAutoCacheStore.online, lib/playback/serverReach). */
export type Connectivity = 'online' | 'offline' | 'server-down';

/** The Android app's hint on a start with no network (OfflineShell.kt). */
export const OFFLINE_HINT_PARAM = 'ember-offline';
/** Where the shell worker sends a page it has no copy of while offline. */
const LIBRARY_OFFLINE_PARAM = 'offline';
/** How long after a mount `navigator.onLine === false` is believed (it reads
 *  false for the first moments of a page load on some browsers). */
export const SETTLE_MS = 2000;
/** While not online, how often to ask the server whether it is back. */
export const PING_RETRY_MS = 15_000;
/** The same while the browser says there is no connection at all: it can
 *  be wrong (a WebView that missed the network coming back), so the server
 *  is still asked, less often. */
export const PING_RETRY_OFFLINE_MS = 30_000;
/** At most one ping per this long, however many calls fail. */
export const PING_MIN_GAP_MS = 5_000;
/** The page's last known state, across the full page loads an offline
 *  navigation makes (the shell worker serves each one from its snapshot). */
export const CONNECTIVITY_SESSION_KEY = 'ember.connectivity';
/** A remembered offline state older than this is not trusted at start. */
export const REMEMBER_MS = 10 * 60_000;
const PING_PATH = '/api/version';
const GATEWAY = [502, 503, 504];

const BASE = (process.env.NEXT_PUBLIC_API_BASE_URL ?? '').replace(/\/+$/, '');

interface ConnectivityState {
  status: Connectivity;
}

function navigatorOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function hinted(search: string): boolean {
  const params = new URLSearchParams(search);
  return params.get(OFFLINE_HINT_PARAM) === '1' || params.get(LIBRARY_OFFLINE_PARAM) === '1';
}

function remembered(now: number): Connectivity | null {
  try {
    const raw = sessionStorage.getItem(CONNECTIVITY_SESSION_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw) as { status?: unknown; at?: unknown };
    if (saved.status !== 'offline' && saved.status !== 'server-down') return null;
    if (typeof saved.at !== 'number' || now - saved.at > REMEMBER_MS || saved.at > now) return null;
    return saved.status;
  } catch {
    return null;
  }
}

function remember(status: Connectivity): void {
  try {
    if (status === 'online') sessionStorage.removeItem(CONNECTIVITY_SESSION_KEY);
    else sessionStorage.setItem(CONNECTIVITY_SESSION_KEY, JSON.stringify({ status, at: Date.now() }));
  } catch {
    // No storage: the next page load starts optimistic, as before.
  }
}

/** What this page starts as. Not online only on evidence: the app's hint,
 *  the shell worker's redirect, or an offline state this tab saw moments
 *  ago (the previous page of an offline navigation). */
export function startingStatus(search: string, now: number = Date.now()): Connectivity {
  if (hinted(search)) return 'offline';
  const before = remembered(now);
  if (before === 'offline') return 'offline';
  if (before === 'server-down') return navigatorOffline() ? 'offline' : 'server-down';
  return 'online';
}

export const connectivityStore = createStore<ConnectivityState>(() => ({
  status: typeof window === 'undefined' ? 'online' : startingStatus(window.location.search),
}));

let retryTimer: ReturnType<typeof setTimeout> | null = null;
let pinging: Promise<Connectivity> | null = null;
let lastPingAt = 0;
/** The server answered while `navigator.onLine` said false: the flag is
 *  wrong on this device for now, so settles and failed calls stop trusting
 *  it until the browser's own events say something new. */
let navigatorWrong = false;

/** No connection, as far as can be told: the browser says so and the
 *  server has not proven it wrong. */
function believedOffline(): boolean {
  return navigatorOffline() && !navigatorWrong;
}

export function connectivityStatus(): Connectivity {
  return connectivityStore.getState().status;
}

export function isOnlineNow(): boolean {
  return connectivityStatus() === 'online';
}

function scheduleRetry(): void {
  if (retryTimer !== null || typeof window === 'undefined') return;
  // Asked even when the browser says there is no connection (it can be
  // wrong, and a stuck offline state pauses every query); less often then.
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (connectivityStatus() === 'online') return;
    void pingServer({ force: true });
    scheduleRetry();
  }, navigatorOffline() ? PING_RETRY_OFFLINE_MS : PING_RETRY_MS);
}

function stopRetry(): void {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
}

export function setConnectivity(status: Connectivity): void {
  if (status === 'online') stopRetry();
  else scheduleRetry();
  if (connectivityStatus() === status) return;
  remember(status);
  connectivityStore.setState({ status });
}

/** Asks /api/version whether Ember answers. Any answer from Ember itself is
 *  online; a gateway's 502-504 or no answer is server-down (offline when the
 *  browser says it has no connection). One at a time, and at most one per
 *  PING_MIN_GAP_MS unless `force`. */
export function pingServer({ force = false }: { force?: boolean } = {}): Promise<Connectivity> {
  if (pinging) return pinging;
  const now = Date.now();
  if (!force && now - lastPingAt < PING_MIN_GAP_MS) return Promise.resolve(connectivityStatus());
  lastPingAt = now;
  pinging = (async (): Promise<Connectivity> => {
    let next: Connectivity;
    try {
      const res = await fetch(`${BASE}${PING_PATH}`, { cache: 'no-store', credentials: 'include' });
      next = GATEWAY.includes(res.status) ? 'server-down' : 'online';
      // Something answered: whatever navigator.onLine says is not so.
      if (navigatorOffline()) navigatorWrong = true;
    } catch {
      next = navigatorOffline() ? 'offline' : 'server-down';
    }
    setConnectivity(next);
    return next;
  })().finally(() => {
    pinging = null;
  });
  return pinging;
}

/** An api call got no answer at all (lib/api req()). */
export function noteRequestFailed(): void {
  if (believedOffline()) {
    setConnectivity('offline');
    return;
  }
  void pingServer();
}

/** An api call got an HTTP answer from Ember: it is reachable. */
export function noteServerAnswered(): void {
  if (connectivityStatus() !== 'online') setConnectivity('online');
}

/** A mount's settle (see useOnline): the browser still says offline. That
 *  is believed (queries pause at once) but checked with the server, whose
 *  answer wins. */
export function settleConnectivity(): void {
  if (!believedOffline()) return;
  setConnectivity('offline');
  void pingServer();
}

function install(): void {
  window.addEventListener('online', () => {
    navigatorWrong = false;
    setConnectivity('online');
  });
  window.addEventListener('offline', () => {
    // A fresh event from the browser is believed again.
    navigatorWrong = false;
    setConnectivity('offline');
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && connectivityStatus() !== 'online') void pingServer();
  });
  const status = connectivityStatus();
  if (status !== 'online') {
    remember(status);
    scheduleRetry();
    // Started offline (a hint, or the previous page's state): find out at
    // once rather than in PING_RETRY_MS. With no connection it fails at once.
    void pingServer({ force: true });
  }
}

if (typeof window !== 'undefined') install();

const subscribe = (cb: () => void) => connectivityStore.subscribe(cb);
const serverSnapshot = (): Connectivity => 'online';

/** The connectivity state for a component. The server render, and so the
 *  hydration pass, is always `online`: a page the Android app opened offline
 *  hydrates like any other and turns offline right after. */
export function useConnectivity(): Connectivity {
  return useSyncExternalStore(subscribe, connectivityStatus, serverSnapshot);
}

/** Feeds TanStack Query's onlineManager: queries pause while not online
 *  (and resume when it is) instead of failing into error states. The store
 *  drives it directly, not through the manager's own listener, which the
 *  manager drops whenever no query client is mounted. */
let unbindQueryOnline: (() => void) | null = null;
export function bindQueryOnline(manager: {
  setOnline: (online: boolean) => void;
  setEventListener: (setup: (setOnline: (online: boolean) => void) => (() => void) | undefined) => void;
}): void {
  unbindQueryOnline?.();
  manager.setEventListener((setOnline) => {
    setOnline(isOnlineNow());
    return undefined;
  });
  unbindQueryOnline = connectivityStore.subscribe((s) => manager.setOnline(s.status === 'online'));
}

/** Tests only. */
export function resetConnectivityForTests(status: Connectivity = 'online'): void {
  stopRetry();
  pinging = null;
  lastPingAt = 0;
  navigatorWrong = false;
  try {
    sessionStorage.removeItem(CONNECTIVITY_SESSION_KEY);
  } catch {
    /* no storage */
  }
  connectivityStore.setState({ status });
}
