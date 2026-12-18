// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLyricsDiskCache, LYRICS_FOUND_TTL_MS, LYRICS_MISS_TTL_MS } from './lyricsDiskCache';

/** The server's lyrics answers on disk: a restart answers from here, not
 *  from LRCLib again. "No lyrics" keeps a day, found lyrics a month. */

type R = { lyrics: string | null; source: string; url: string | null; synced?: { time: number; text: string }[] };
const FOUND: R = { lyrics: 'words', source: 'lrclib', url: null, synced: [{ time: 1, text: 'words' }] };
const NONE: R = { lyrics: null, source: 'none', url: null };

let dir: string;
let now = 1_000_000;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'lyrics-cache-'));
  now = 1_000_000;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const make = (maxFiles?: number) => createLyricsDiskCache<R>({ dir, maxFiles, now: () => now });

describe('lyrics disk cache', () => {
  it('a miss answers null, a written answer comes back, also from a new instance (a restart)', async () => {
    const c = make();
    expect(await c.get('k')).toBeNull();
    await c.set('k', FOUND);
    expect(await c.get('k')).toEqual(FOUND);
    expect(await make().get('k')).toEqual(FOUND);
    expect(await make().get('other')).toBeNull();
  });

  it('found lyrics keep for a month', async () => {
    const c = make();
    await c.set('k', FOUND);
    now += LYRICS_FOUND_TTL_MS - 1;
    expect(await c.get('k')).toEqual(FOUND);
    now += 2;
    expect(await c.get('k')).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('"no lyrics" keeps for a day only', async () => {
    const c = make();
    await c.set('k', NONE);
    now += LYRICS_MISS_TTL_MS - 1;
    expect(await c.get('k')).toEqual(NONE);
    now += 2;
    expect(await c.get('k')).toBeNull();
  });

  it('past the cap the oldest files go', async () => {
    const nameOf = (k: string) => `${createHash('sha1').update(k).digest('hex')}.json`;
    const c = make(10);
    for (let i = 0; i < 10; i++) await c.set(`k${i}`, FOUND);
    expect(readdirSync(dir)).toHaveLength(10);
    // Give each file a known age, k0 the oldest.
    for (let i = 0; i < 10; i++) {
      const t = new Date(2020, 0, 1 + i);
      utimesSync(path.join(dir, nameOf(`k${i}`)), t, t);
    }
    // The first write of a new process sweeps: 11 files, cap 10, down to 9.
    await make(10).set('k10', FOUND);
    const left = new Set(readdirSync(dir));
    expect(left.size).toBe(9);
    expect(left.has(nameOf('k0'))).toBe(false);
    expect(left.has(nameOf('k1'))).toBe(false);
    expect(left.has(nameOf('k9'))).toBe(true);
    expect(left.has(nameOf('k10'))).toBe(true);
  });

  it('an unwritable dir costs the cache, never throws', async () => {
    const c = createLyricsDiskCache<R>({ dir: '/dev/null/nope' });
    await expect(c.set('k', FOUND)).resolves.toBeUndefined();
    expect(await c.get('k')).toBeNull();
  });
});

describe('getLyrics reads the disk cache after a restart', () => {
  it('a second process answers from disk without asking LRCLib', async () => {
    vi.stubEnv('LYRICS_CACHE_DIR', dir);
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify([{ id: 1, duration: 200, plainLyrics: 'disk words', syncedLyrics: '[00:01.00]disk words' }])),
    );
    vi.stubGlobal('fetch', fetchSpy);
    vi.resetModules();
    const first = await import('./sources/youtube');
    const a = await first.getLyrics('Disk Song', 'Band', 200);
    expect(a.lyrics).toBe('disk words');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // The disk write is not awaited by getLyrics: let it land.
    await vi.waitFor(() => expect(readdirSync(dir).filter((n) => n.endsWith('.json'))).toHaveLength(1));

    vi.resetModules();
    const second = await import('./sources/youtube');
    const b = await second.getLyrics('Disk Song', 'Band', 200);
    expect(b).toEqual(a);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
});
