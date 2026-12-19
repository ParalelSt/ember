'use client';

import { usePlayerStore } from '@/stores/usePlayerStore';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { detectShell } from '@/lib/playback/detectShell';
import type { ClientSnapshot, LogEntry, LogKind, LogLevel, ReportContext } from './types';
import { scrub } from './sanitize';
import { maybeAutoReport } from '@/lib/autoReport';
import { failedChunkUrl, installNavigationIntent, isChunkLoadError, reloadForChunkFailure } from '@/lib/chunkReload';
import { routeShape } from '@/lib/perf/route';
import { crumbRoute } from './shape';

/** Hears every route change: the new path, the one before, and whether it
 *  came from pushState or back/forward (lib/perf/client.ts). */
export type RouteListener = (path: string, from: string, how: 'push' | 'pop') => void;

// lib/ stays framework-free (no React/Next imports: see eslint.config.mjs),
// but the zustand stores are plain JS modules with a getState() escape hatch,
// so reading them here (rather than pushing context up through
// setContextProvider) keeps the context envelope in one place. backendKind
// has no store of its own (it is a PlayerProvider ref), so that one field
// comes in through setContext() instead.
export const RING_MAX = 500;
/** Chatty breadcrumbs each get a share of the ring: over its share, a
 *  category's own oldest entry goes first, so route, playback, download and
 *  network steps survive a long session full of console warnings. Errors are
 *  never capped. */
export const CATEGORY_CAPS: Record<string, number> = { console: 100, cache: 60, click: 100 };
const STORAGE_KEY = 'ember.logs.last';
const STORAGE_MAX_BYTES = 256 * 1024; // ~256 KB
const CONSOLE_DEDUPE_MS = 1000;
const LIFECYCLE_DEDUPE_MS = 1000;
/** Most console texts remembered for the dedupe. Only the last second
 *  counts, and messages that carry ids or URLs are each new, so on a long
 *  session the map grew without end. */
export const CONSOLE_SEEN_MAX = 200;
/** Window errors that are the browser's notices, not faults: Chrome's and
 *  older browsers' wording for a ResizeObserver whose callback changed a size
 *  it was still reporting on. */
const BENIGN_ERRORS = /^ResizeObserver loop (completed with undelivered notifications|limit exceeded)/;

class ClientLogger {
  private current: LogEntry[] = [];
  private previous: LogEntry[] = [];
  readonly sessionId: string = uuid();
  private booted = false;
  /** Fields no store owns (currently just backendKind). Merged into every
   *  snapshot's context. */
  private contextOverrides: Partial<ReportContext> = {};
  /** Last navigator.storage.estimate() result: refreshed best-effort on
   *  boot; estimate() is async so snapshot() stays synchronous by reading
   *  this cached value instead of awaiting. */
  private storageEstimate: { usage: number; quota: number } | undefined;
  /** category:message -> ts of the last time it was recorded, for the
   *  console.error/warn 1 s dedupe. */
  private consoleSeen = new Map<string, number>();
  private lastRoute = '';
  /** Entries per capped bucket in `current` (see CATEGORY_CAPS). */
  private bucketCounts = new Map<string, number>();
  private routeListeners = new Set<RouteListener>();

  /** Idempotent. Hydrates `previous` from localStorage, registers global error
   *  handlers, a pagehide flush, and the automatic breadcrumb hooks (console,
   *  clicks, route changes). Safe to call multiple times. */
  boot(): void {
    if (this.booted || typeof window === 'undefined') return;
    this.booted = true;

    // Hydrate previous-session archive.
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) this.previous = cleanArchive(JSON.parse(raw) as LogEntry[]);
    } catch {
      // Corrupt / quota / disabled storage, start empty.
      this.previous = [];
    }

    // Global JS exceptions.
    window.addEventListener('error', (e) => {
      const data = { filename: e.filename, lineno: e.lineno, colno: e.colno };
      // The browser deferring some size changes to the next frame. Nothing
      // broke, so it stays a breadcrumb: as an error it went out as an
      // automatic report and used up one of the session's three.
      if (BENIGN_ERRORS.test(e.message ?? '')) {
        this.warn('js', e.message, data);
        return;
      }
      this.error('js', e.message || 'window error', data, e.error);
    });
    window.addEventListener('unhandledrejection', (e) => {
      const reason = e.reason;
      const msg = reason instanceof Error ? reason.message : String(reason ?? 'unhandled rejection');
      const err = reason instanceof Error ? reason : undefined;
      this.error('js', msg, { reason: safeJson(reason) }, err);
    });

    // Flush ring buffer to localStorage on tab hide / close. The hidden
    // crumb goes in first, so the archive ends with it.
    window.addEventListener('pagehide', () => this.flush());
    window.addEventListener('visibilitychange', () => {
      this.recordVisibility(document.visibilityState === 'hidden');
      if (document.visibilityState === 'hidden') this.flush();
    });

    installNavigationIntent();
    this.installConsoleBreadcrumbs();
    this.installClickBreadcrumbs();
    this.installRouteBreadcrumbs();
    this.installLifecycleBreadcrumbs();
    this.refreshStorageEstimate();
  }

  /** When the page went to the background, for the time away on return. */
  private hiddenAt: number | null = null;
  /** message -> ts of its last record, for the lifecycle and network dedupe
   *  (Android flaps online and offline, and fires pause with hidden). */
  private lifecycleSeen = new Map<string, number>();

  private recordVisibility(hidden: boolean): void {
    if (hidden) {
      if (this.hiddenAt !== null) return;
      this.hiddenAt = Date.now();
      this.breadcrumb('lifecycle', 'hidden');
      return;
    }
    if (this.hiddenAt === null) return;
    const awayMs = Date.now() - this.hiddenAt;
    this.hiddenAt = null;
    this.breadcrumb('lifecycle', 'visible', { awayMs });
  }

  /** The browser's online and offline events, and the Android app's pause
   *  and resume (Capacitor fires them on document; so does a page coming
   *  out of a freeze). Each message at most once a second. */
  private installLifecycleBreadcrumbs(): void {
    const once = (category: string, message: string) => {
      const key = `${category}:${message}`;
      const now = Date.now();
      const last = this.lifecycleSeen.get(key);
      if (last !== undefined && now - last < LIFECYCLE_DEDUPE_MS) return;
      this.lifecycleSeen.set(key, now);
      this.breadcrumb(category, message);
    };
    window.addEventListener('online', () => once('network', 'browser online'));
    window.addEventListener('offline', () => once('network', 'browser offline'));
    document.addEventListener('pause', () => once('lifecycle', 'app pause'));
    document.addEventListener('resume', () => once('lifecycle', 'app resume'));
  }

  /** Fields the store layer has no home for (only backendKind today). Merged
   *  into the context envelope on every snapshot(). */
  setContext(partial: Partial<ReportContext>): void {
    this.contextOverrides = { ...this.contextOverrides, ...partial };
  }

  private installConsoleBreadcrumbs(): void {
    const origError = console.error.bind(console);
    const origWarn = console.warn.bind(console);
    console.error = (...args: unknown[]) => {
      origError(...args);
      this.recordConsole('error', args);
    };
    console.warn = (...args: unknown[]) => {
      origWarn(...args);
      this.recordConsole('warn', args);
    };
  }

  /** Test seam: how many console texts the dedupe remembers. */
  consoleSeenCount(): number {
    return this.consoleSeen.size;
  }

  private recordConsole(level: 'error' | 'warn', args: unknown[]): void {
    const message = args.map((a) => (a instanceof Error ? a.message : String(a))).join(' ');
    const key = `${level}:${message}`;
    const now = Date.now();
    const last = this.consoleSeen.get(key);
    if (last !== undefined && now - last < CONSOLE_DEDUPE_MS) return;
    // Re-inserted, so the map runs oldest first.
    this.consoleSeen.delete(key);
    this.consoleSeen.set(key, now);
    if (this.consoleSeen.size > CONSOLE_SEEN_MAX) {
      for (const [k, at] of this.consoleSeen) {
        if (this.consoleSeen.size <= CONSOLE_SEEN_MAX && now - at < CONSOLE_DEDUPE_MS) break;
        this.consoleSeen.delete(k);
      }
    }
    this.breadcrumb('console', message, { level });
  }

  /** Capture-phase click listener: only reports elements deliberately
   *  labelled for accessibility (closest aria-labelled button/link), and only
   *  the label + route: never text content, which could carry user data.
   *  Nav links (side nav, drawer, bottom bar) carry a data-nav name instead
   *  and are logged with where they lead, ids taken out. */
  private installClickBreadcrumbs(): void {
    document.addEventListener('click', (e) => {
      const target = e.target as Element | null;
      const navLink = target?.closest('a[data-nav]');
      if (navLink) {
        const area = navLink.closest('[data-nav-area]')?.getAttribute('data-nav-area') ?? undefined;
        this.breadcrumb('ui', 'nav', {
          label: navLink.getAttribute('data-nav'),
          to: routeShape(navLink.getAttribute('href') ?? ''),
          ...(area ? { area } : {}),
          route: routeShape(window.location.pathname),
        });
        return;
      }
      const el = target?.closest('button[aria-label], a[aria-label]');
      const label = el?.getAttribute('aria-label');
      if (!label) return;
      this.breadcrumb('ui', 'click', { label, route: routeShape(window.location.pathname) });
    }, { capture: true });
  }

  /** Hears route changes from here on. Returns the unsubscribe. */
  onRoute(fn: RouteListener): () => void {
    this.routeListeners.add(fn);
    return () => this.routeListeners.delete(fn);
  }

  /** Entries in this session's ring (a size the perf log samples). */
  ringSize(): number {
    return this.current.length;
  }

  /** SPA route changes: Next's router (and any other pushState navigation)
   *  goes through history.pushState, back/forward through popstate. Records
   *  the initial route too, so this is the one place route breadcrumbs come
   *  from (nothing else should call breadcrumb('route', ...)). */
  private installRouteBreadcrumbs(): void {
    this.lastRoute = window.location.pathname;
    this.routeCrumb(this.lastRoute);

    const recordIfChanged = (how: 'push' | 'pop') => {
      const path = window.location.pathname;
      if (path === this.lastRoute) return;
      const from = this.lastRoute;
      this.lastRoute = path;
      this.routeCrumb(path);
      for (const fn of this.routeListeners) {
        try {
          fn(path, from, how);
        } catch {
          // A listener never breaks navigation.
        }
      }
    };
    window.addEventListener('popstate', () => recordIfChanged('pop'));

    const origPushState = history.pushState.bind(history);
    history.pushState = ((...args: Parameters<History['pushState']>) => {
      origPushState(...args);
      recordIfChanged('push');
    }) as History['pushState'];
  }

  /** The shaped route (`/album/:id`), with the id kept only for an entity
   *  page: a QR sign-in token or an invite code in the path is never written
   *  down (lib/logger/shape.ts). */
  private routeCrumb(path: string): void {
    const { route, id } = crumbRoute(path);
    this.breadcrumb('route', route, id ? { id } : undefined);
  }

  private refreshStorageEstimate(): void {
    if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return;
    navigator.storage.estimate()
      .then((est) => {
        this.storageEstimate = { usage: est.usage ?? 0, quota: est.quota ?? 0 };
      })
      .catch(() => {
        // Unsupported / denied: context envelope just omits it.
      });
  }

  error(category: string, message: string, data?: unknown, err?: Error | unknown): void {
    try {
      // A stale build asking for chunks the server no longer has: one guarded
      // full reload fixes it, so it is a warning, never an automatic report.
      if (isChunkLoadError(err, message) && reloadForChunkFailure(Date.now(), failedChunkUrl(err, message))) {
        this.warn('chunk', `reloading after: ${message}`, data);
        this.flush();
        return;
      }
      const entry = this.push('error', 'error', category, message, data, err);
      // Fire-and-forget: autoReport.ts owns every gate (signed in, the
      // Settings toggle, the manual dialog, dedupe, the session cap) and
      // never throws back into here.
      maybeAutoReport(entry);
    } catch (e) {
      console.warn('[logger.error] internal failure', e);
    }
  }

  breadcrumb(category: string, message: string, data?: unknown): void {
    try {
      this.push('breadcrumb', 'info', category, message, data);
    } catch (e) {
      console.warn('[logger.breadcrumb] internal failure', e);
    }
  }

  /** A breadcrumb that should read as a warning rather than plain info (for
   *  example a native `warn` event forwarded by nativeLog.ts): same kind as
   *  breadcrumb(), but the entry's own level is 'warn' instead of always
   *  'info'. */
  warn(category: string, message: string, data?: unknown): void {
    try {
      this.push('breadcrumb', 'warn', category, message, data);
    } catch (e) {
      console.warn('[logger.warn] internal failure', e);
    }
  }

  /** Snapshot of current ring + previous-session archive, plus a context
   *  envelope of what the app was doing, scrubbed and ready for submission. */
  snapshot(): ClientSnapshot {
    return {
      current: scrub(this.current) as LogEntry[],
      previous: scrub(this.previous) as LogEntry[],
      sessionId: this.sessionId,
      context: scrub(this.buildContext()) as ReportContext,
    };
  }

  /** Built at call time, not cached, so a snapshot always reflects the
   *  moment it was taken. SSR-safe: returns a minimal/inert envelope when
   *  called with no window (context.setContext overrides still apply). */
  private buildContext(): ReportContext {
    if (typeof window === 'undefined') {
      return {
        appVersion: readAppVersion(),
        shell: 'web',
        platform: '',
        language: '',
        online: true,
        route: '',
        viewport: { w: 0, h: 0 },
        track: null,
        queue: { index: -1, length: 0 },
        backendKind: null,
        isPlaying: false,
        loopMode: 'off',
        shuffle: false,
        offlinePins: 0,
        ...this.contextOverrides,
      };
    }

    const player = usePlayerStore.getState();
    const offline = useOfflineStore.getState();
    const track = player.queue[player.index] ?? null;

    return {
      appVersion: readAppVersion(),
      shell: detectShell(),
      platform: navigator.platform ?? '',
      language: navigator.language ?? '',
      online: navigator.onLine,
      route: routeShape(window.location.pathname),
      viewport: { w: window.innerWidth, h: window.innerHeight },
      track: track ? { id: track.id, source: track.source, title: track.title } : null,
      queue: { index: player.index, length: player.queue.length },
      backendKind: null,
      isPlaying: player.isPlaying,
      loopMode: player.loopMode,
      shuffle: player.shuffle,
      offlinePins: offline.downloaded.length,
      storageEstimate: this.storageEstimate,
      ...this.contextOverrides,
    };
  }

  private push(
    kind: LogKind,
    level: LogLevel,
    category: string,
    message: string,
    data?: unknown,
    err?: Error | unknown,
  ): LogEntry {
    const entry: LogEntry = {
      ts: Date.now(),
      kind,
      level,
      category,
      message,
      sessionId: this.sessionId,
    };
    if (data !== undefined) entry.data = data;
    if (err instanceof Error && err.stack) entry.stack = err.stack;

    this.current.push(entry);
    const bucket = cappedBucket(entry);
    if (bucket) {
      const count = (this.bucketCounts.get(bucket) ?? 0) + 1;
      this.bucketCounts.set(bucket, count);
      if (count > CATEGORY_CAPS[bucket]) {
        const i = this.current.findIndex((e) => cappedBucket(e) === bucket);
        this.current.splice(i, 1);
        this.bucketCounts.set(bucket, count - 1);
      }
    }
    // Drop oldest if over the cap.
    if (this.current.length > RING_MAX) {
      for (const dropped of this.current.splice(0, this.current.length - RING_MAX)) {
        const b = cappedBucket(dropped);
        if (b) this.bucketCounts.set(b, (this.bucketCounts.get(b) ?? 1) - 1);
      }
    }
    return entry;
  }

  private flush(): void {
    if (typeof window === 'undefined') return;
    try {
      let payload = JSON.stringify(this.current);
      // If oversized, drop oldest half and retry once.
      if (payload.length > STORAGE_MAX_BYTES) {
        const half = Math.floor(this.current.length / 2);
        const trimmed = this.current.slice(half);
        payload = JSON.stringify(trimmed);
      }
      window.localStorage.setItem(STORAGE_KEY, payload);
    } catch {
      // Quota / disabled, skip silently. Current session still works.
    }
  }
}

/** Which capped share of the ring an entry counts against, if any. */
function cappedBucket(e: LogEntry): string | undefined {
  if (e.kind === 'error') return undefined;
  if (e.category === 'console' || e.category === 'cache') return e.category;
  if (e.category === 'ui' && e.message === 'click') return 'click';
  return undefined;
}

/** The previous session's ring as an older build flushed it: its route
 *  crumbs and click routes were raw paths (a QR sign-in token, an invite
 *  code). Shaped again on the way in, so no report sends one. */
function cleanArchive(entries: LogEntry[]): LogEntry[] {
  if (!Array.isArray(entries)) return [];
  return entries.map((e) => {
    if (!e || typeof e !== 'object') return e;
    let out = e;
    if (e.category === 'route' && typeof e.message === 'string' && e.message.startsWith('/')) {
      const { route, id } = crumbRoute(e.message);
      out = { ...out, message: route };
      if (id) out.data = { id };
      else delete out.data;
    }
    const data = out.data as Record<string, unknown> | undefined;
    if (data && typeof data === 'object' && typeof data.route === 'string') {
      out = { ...out, data: { ...data, route: routeShape(data.route) } };
    }
    return out;
  });
}

function readAppVersion(): string {
  return process.env.NEXT_PUBLIC_APP_VERSION ?? 'unknown';
}

function uuid(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  // Fallback for older environments.
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function safeJson(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

/** Module-level singleton, multiple imports share the same buffer. */
export const logger = new ClientLogger();
