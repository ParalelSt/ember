import 'server-only';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

/** Lyrics answers kept on the server's disk, under the audio cache dir
 *  (MUSIC_DIR/lyrics-cache, next to charts.json and trending.json), so a
 *  restart does not ask LRCLib (or the Genius helper) again for every song.
 *  The in-memory memo in lib/sources/youtube stays in front of it.
 *
 *  One small JSON file per lookup key. Found lyrics keep for
 *  FOUND_TTL_MS; "no lyrics" keeps for MISS_TTL_MS only, since LRCLib
 *  gains songs over time. Past MAX_FILES the oldest files go. */

export const LYRICS_FOUND_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const LYRICS_MISS_TTL_MS = 24 * 60 * 60 * 1000;
export const LYRICS_DISK_MAX_FILES = 5000;
/** A sweep for files past the cap runs on the first write and then every
 *  this many writes: listing the dir on every write is wasted work. */
const SWEEP_EVERY = 100;

export interface CachedLyrics {
  lyrics: string | null;
  synced?: unknown[];
}

interface Stored<T> {
  key: string;
  expires: number;
  result: T;
}

export interface LyricsDiskCache<T extends CachedLyrics> {
  get(key: string): Promise<T | null>;
  set(key: string, result: T): Promise<void>;
}

export interface LyricsDiskCacheOptions {
  dir: string;
  maxFiles?: number;
  foundTtlMs?: number;
  missTtlMs?: number;
  now?: () => number;
}

const fileFor = (dir: string, key: string) =>
  path.join(dir, `${createHash('sha1').update(key).digest('hex')}.json`);

const found = (r: CachedLyrics) => !!r.lyrics || (Array.isArray(r.synced) && r.synced.length > 0);

export function createLyricsDiskCache<T extends CachedLyrics>(opts: LyricsDiskCacheOptions): LyricsDiskCache<T> {
  const { dir } = opts;
  const maxFiles = opts.maxFiles ?? LYRICS_DISK_MAX_FILES;
  const foundTtl = opts.foundTtlMs ?? LYRICS_FOUND_TTL_MS;
  const missTtl = opts.missTtlMs ?? LYRICS_MISS_TTL_MS;
  const now = opts.now ?? Date.now;
  let writes = 0;
  let sweeping: Promise<void> | null = null;

  async function sweep(): Promise<void> {
    const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith('.json'));
    if (names.length <= maxFiles) return;
    const aged = await Promise.all(
      names.map(async (n) => {
        const st = await fs.stat(path.join(dir, n)).catch(() => null);
        return { n, at: st?.mtimeMs ?? 0 };
      }),
    );
    aged.sort((a, b) => a.at - b.at);
    // Down to 90 % of the cap, so the next few writes do not sweep again.
    const drop = aged.slice(0, names.length - Math.floor(maxFiles * 0.9));
    await Promise.all(drop.map(({ n }) => fs.unlink(path.join(dir, n)).catch(() => {})));
  }

  return {
    async get(key) {
      const file = fileFor(dir, key);
      let stored: Stored<T>;
      try {
        stored = JSON.parse(await fs.readFile(file, 'utf8')) as Stored<T>;
      } catch {
        return null;
      }
      if (!stored || stored.key !== key || typeof stored.expires !== 'number' || !stored.result) return null;
      if (stored.expires <= now()) {
        await fs.unlink(file).catch(() => {});
        return null;
      }
      return stored.result;
    },

    async set(key, result) {
      const file = fileFor(dir, key);
      const stored: Stored<T> = { key, expires: now() + (found(result) ? foundTtl : missTtl), result };
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      try {
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(tmp, JSON.stringify(stored));
        await fs.rename(tmp, file);
      } catch {
        // A full or read-only disk costs the cache, never the answer.
        await fs.unlink(tmp).catch(() => {});
        return;
      }
      if (writes++ % SWEEP_EVERY === 0 && !sweeping) {
        sweeping = sweep().finally(() => {
          sweeping = null;
        });
        await sweeping;
      }
    },
  };
}

/** Where the server keeps it: LYRICS_CACHE_DIR, else MUSIC_DIR/lyrics-cache.
 *  Null under the test runner unless LYRICS_CACHE_DIR is set, so a test
 *  never writes into the checkout's audio cache. */
export function defaultLyricsCacheDir(): string | null {
  if (process.env.LYRICS_CACHE_DIR) return process.env.LYRICS_CACHE_DIR;
  if (process.env.VITEST) return null;
  const root = path.resolve(process.cwd(), '..', '..');
  const musicDir = process.env.MUSIC_DIR ?? path.join(root, 'my_music');
  return path.join(musicDir, 'lyrics-cache');
}
