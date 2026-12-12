import { dehydrate, hydrate, type DehydratedState, type QueryClient } from '@tanstack/react-query';

/** The shape of what is stored. Bump the prefix (v3, ...) only when the data
 *  of a persisted key changes shape: an app update alone keeps the cache, so
 *  the first start after one still has the lists, offline too. */
const PREFIX = 'ember.qcache.v2:';
/** Online, a saved list older than this is not shown (it refreshes anyway,
 *  but a day-old Home is more confusing than a spinner). */
export const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_TOTAL = 2.5 * 1024 * 1024;
const MAX_QUERY = 1024 * 1024;

/** The lists an offline start needs: the library, likes, an opened
 *  playlist, Recently played, the mixes. Kept whatever their age while
 *  offline: an old list beats none. */
export const OFFLINE_CRITICAL_KEYS: readonly (readonly unknown[])[] = [
  ['playlists'], // The signed-in member's library list.
  ['likes'], // Liked songs (hearts, the Liked page).
  ['playlist'], // Each opened playlist with its songs, keyed by id.
  ['history'], // Recently played.
  ['mixes'], // Home mixes list.
];

/** Only compact list data used to paint the first screen is persisted. */
export const PERSISTED_QUERY_KEYS: readonly (readonly unknown[])[] = [
  ...OFFLINE_CRITICAL_KEYS,
  ['recent-searches'], // Small, user-specific search history.
  ['recommended'], // Home recommendation shelves, keyed by seed.
  ['trending'], // Public Home shelf.
  ['new-releases'], // Home new releases shelf.
  ['listening'], // The compact recent activity list shown in Home's friends row.
];

export const queryCacheStorageKey = (userId: string) => `${PREFIX}${userId}`;

type CacheBlob = { savedAt: number; state: DehydratedState };
type Persisted = DehydratedState['queries'][number];

const matches = (key: readonly unknown[], list: readonly (readonly unknown[])[]) =>
  list.some((prefix) => prefix.every((part, i) => key[i] === part));
const isAllowed = (key: readonly unknown[]) => matches(key, PERSISTED_QUERY_KEYS);
export const isOfflineCritical = (key: readonly unknown[]) => matches(key, OFFLINE_CRITICAL_KEYS);

const blobSize = (queries: Persisted[], now: number) =>
  JSON.stringify({ savedAt: now, state: { mutations: [], queries } }).length;

export function saveQueryCache(client: QueryClient, userId: string, storage: Storage = localStorage, now = Date.now()): void {
  try {
    if (!userId) return;
    const state = dehydrate(client, { shouldDehydrateQuery: (q) => q.state.status === 'success' && isAllowed(q.queryKey) });
    const selected = state.queries
      .map((query) => ({ query, size: JSON.stringify(query).length, critical: isOfflineCritical(query.queryKey) }))
      .filter((item) => item.size <= MAX_QUERY);
    // Over the cap: the Home shelves go first, then the largest lists.
    selected.sort((a, b) => Number(b.critical) - Number(a.critical) || a.size - b.size);
    while (selected.length && blobSize(selected.map((x) => x.query), now) > MAX_TOTAL) selected.pop();
    const blob: CacheBlob = { savedAt: now, state: { mutations: [], queries: selected.map((x) => x.query) } };
    storage.setItem(queryCacheStorageKey(userId), JSON.stringify(blob));
  } catch { /* Storage is optional; the in-memory cache remains authoritative. */ }
}

/** Puts the account's saved lists into the cache. Online, only lists saved
 *  in the last MAX_AGE_MS; `offline`, the offline-critical ones whatever
 *  their age (the rest still follow the age rule). True when anything was
 *  restored. An old blob is left in place: the next save replaces it, and
 *  an offline start later may still need it. */
export function restoreQueryCache(
  client: QueryClient,
  userId: string | null,
  { storage = localStorage, now = Date.now(), offline = false }: { storage?: Storage; now?: number; offline?: boolean } = {},
): boolean {
  try {
    if (!userId) return false;
    const key = queryCacheStorageKey(userId);
    const raw = storage.getItem(key);
    if (!raw) return false;
    const blob = JSON.parse(raw) as CacheBlob;
    if (!Number.isFinite(blob.savedAt) || !Array.isArray(blob.state?.queries)) {
      storage.removeItem(key);
      return false;
    }
    const fresh = now >= blob.savedAt && now - blob.savedAt <= MAX_AGE_MS;
    const queries = blob.state.queries.filter((q) => isAllowed(q.queryKey) && (fresh || (offline && isOfflineCritical(q.queryKey))));
    if (!queries.length) return false;
    hydrate(client, { ...blob.state, queries });
    return true;
  } catch { return false; }
}

export function removeQueryCache(userId: string, storage: Storage = localStorage): void {
  try { storage.removeItem(queryCacheStorageKey(userId)); } catch { /* Storage is optional. */ }
}
