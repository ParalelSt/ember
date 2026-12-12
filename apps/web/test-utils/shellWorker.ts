import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

// Runs the shell service worker's real files (public/shell-sw.js and
// public/shell-sw/policy.js) in a node vm with a fake worker scope: Cache
// Storage in memory, fetch answered by the test, events dispatched by hand.
// What runs is the file the phone downloads, not a copy of its logic.

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const POLICY_SRC = fs.readFileSync(path.join(PUBLIC, 'shell-sw', 'policy.js'), 'utf8');
const WORKER_SRC = fs.readFileSync(path.join(PUBLIC, 'shell-sw.js'), 'utf8');

/** The rules as the worker sees them. Typed loosely on purpose: the file
 *  is plain JS, and the tests poke it with odd input. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ShellPolicy = Record<string, any>;

export function loadPolicy(): ShellPolicy {
  const scope: Record<string, unknown> = { URL };
  scope.self = scope;
  vm.runInNewContext(POLICY_SRC, scope);
  return scope.EmberShellPolicy as ShellPolicy;
}

function keyOf(input: unknown, origin: string): string {
  const raw = typeof input === 'string' ? input : (input as { url: string }).url;
  return new URL(raw, origin).href;
}

function stripSearch(href: string): string {
  const u = new URL(href);
  u.search = '';
  return u.href;
}

export class FakeCache {
  readonly entries = new Map<string, Response>();
  constructor(
    private readonly origin: string,
    private readonly storage: FakeCacheStorage,
  ) {}

  async match(input: unknown, opts: { ignoreSearch?: boolean } = {}): Promise<Response | undefined> {
    const key = keyOf(input, this.origin);
    for (const [k, v] of this.entries) {
      if (k === key || (opts.ignoreSearch && stripSearch(k) === stripSearch(key))) return v.clone();
    }
    return undefined;
  }

  async put(input: unknown, res: Response): Promise<void> {
    this.entries.set(keyOf(input, this.origin), res.clone());
  }

  async addAll(urls: string[]): Promise<void> {
    const got: [string, Response][] = [];
    for (const u of urls) {
      const res = await this.storage.fetcher(new URL(u, this.origin).href);
      if (!res.ok) throw new TypeError(`addAll: ${u} answered ${res.status}`);
      got.push([u, res]);
    }
    for (const [u, res] of got) await this.put(u, res);
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }
}

export class FakeCacheStorage {
  readonly stores = new Map<string, FakeCache>();
  /** addAll fetches through the worker that uses the storage last, as the
   *  real Cache API fetches in the worker's own scope. */
  constructor(
    private readonly origin: string,
    public fetcher: (input: unknown, init?: unknown) => Promise<Response>,
  ) {}

  async keys(): Promise<string[]> {
    return [...this.stores.keys()];
  }

  async open(name: string): Promise<FakeCache> {
    let c = this.stores.get(name);
    if (!c) {
      c = new FakeCache(this.origin, this);
      this.stores.set(name, c);
    }
    return c;
  }

  /** caches.match: one cache when cacheName is given, else each in turn.
   *  Never creates a cache. */
  async match(input: unknown, opts: { cacheName?: string; ignoreSearch?: boolean } = {}): Promise<Response | undefined> {
    const names = opts.cacheName ? [opts.cacheName] : [...this.stores.keys()];
    for (const name of names) {
      const hit = await this.stores.get(name)?.match(input, opts);
      if (hit) return hit;
    }
    return undefined;
  }

  async has(name: string): Promise<boolean> {
    return this.stores.has(name);
  }

  async delete(name: string): Promise<boolean> {
    return this.stores.delete(name);
  }
}

/** A request as the worker's fetch event carries it. Plain objects, since
 *  node's Request refuses mode 'navigate'. */
export interface FakeRequest {
  method: string;
  url: string;
  mode: string;
  headers: Headers;
}

export function request(url: string, opts: { mode?: string; method?: string; headers?: Record<string, string> } = {}): FakeRequest {
  return { method: opts.method ?? 'GET', url, mode: opts.mode ?? 'cors', headers: new Headers(opts.headers ?? {}) };
}

export interface FetchOutcome {
  /** Whether the worker called respondWith at all. */
  responded: boolean;
  response?: Response;
  /** Set when the promise given to respondWith rejected (a network error). */
  error?: unknown;
}

export interface Worker {
  caches: FakeCacheStorage;
  messages: unknown[];
  navigator: { onLine: boolean };
  skipWaitingCalls: number;
  unregisterCalls: number;
  install(): Promise<void>;
  activate(): Promise<void>;
  fetch(req: FakeRequest): Promise<FetchOutcome>;
  message(data: unknown): Promise<void>;
}

export function startWorker(opts: {
  origin: string;
  build: string;
  fetch: (input: unknown, init?: unknown) => Promise<Response>;
  caches?: FakeCacheStorage;
  /** Shortens the worker's timers (the navigation timeout) for tests. */
  timerScale?: number;
}): Worker {
  const listeners: Record<string, ((e: unknown) => void)[]> = {};
  const messages: unknown[] = [];
  const caches = opts.caches ?? new FakeCacheStorage(opts.origin, opts.fetch);
  caches.fetcher = opts.fetch;
  const navigator = { onLine: true };
  const state = { skipWaitingCalls: 0, unregisterCalls: 0 };
  const scope: Record<string, unknown> = {
    URL,
    Response,
    Headers,
    Promise,
    JSON,
    Date,
    Number,
    Error,
    AbortController,
    console,
    caches,
    navigator,
    fetch: opts.fetch,
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms * (opts.timerScale ?? 1)),
    clearTimeout,
    location: new URL(`${opts.origin}/shell-sw.js?build=${encodeURIComponent(opts.build)}`),
    clients: { matchAll: async () => [{ postMessage: (m: unknown) => messages.push(m) }] },
    skipWaiting: async () => {
      state.skipWaitingCalls++;
    },
    registration: {
      unregister: async () => {
        state.unregisterCalls++;
        return true;
      },
    },
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      (listeners[type] ??= []).push(fn);
    },
    importScripts: (url: string) => {
      if (!url.startsWith('/shell-sw/policy.js')) throw new Error(`unexpected importScripts(${url})`);
      vm.runInContext(POLICY_SRC, ctx);
    },
  };
  scope.self = scope;
  const ctx = vm.createContext(scope);
  vm.runInContext(WORKER_SRC, ctx);

  async function extendable(type: string, extra: Record<string, unknown> = {}): Promise<void> {
    const pending: Promise<unknown>[] = [];
    const event = { ...extra, waitUntil: (p: Promise<unknown>) => pending.push(p) };
    for (const fn of listeners[type] ?? []) fn(event);
    // waitUntil may be called again while earlier promises run.
    for (let i = 0; i < pending.length; i++) await pending[i];
  }

  return {
    caches,
    messages,
    navigator,
    get skipWaitingCalls() {
      return state.skipWaitingCalls;
    },
    get unregisterCalls() {
      return state.unregisterCalls;
    },
    install: () => extendable('install'),
    activate: () => extendable('activate'),
    message: (data: unknown) => extendable('message', { data }),
    async fetch(req: FakeRequest): Promise<FetchOutcome> {
      let answer: Promise<Response> | null = null;
      const pending: Promise<unknown>[] = [];
      const event = {
        request: req,
        respondWith: (p: Promise<Response> | Response) => {
          answer = Promise.resolve(p);
        },
        waitUntil: (p: Promise<unknown>) => pending.push(p),
      };
      for (const fn of listeners.fetch ?? []) fn(event);
      if (!answer) return { responded: false };
      let outcome: FetchOutcome;
      try {
        outcome = { responded: true, response: await (answer as Promise<Response>) };
      } catch (error) {
        outcome = { responded: true, error };
      }
      // Work the worker carries on with after answering (a snapshot
      // refresh). A network that never answers would hold it forever, as a
      // browser would until it stops the worker: give up after a moment.
      for (let i = 0; i < pending.length; i++) await Promise.race([pending[i], new Promise((r) => setTimeout(r, 200))]);
      return outcome;
    },
  };
}
