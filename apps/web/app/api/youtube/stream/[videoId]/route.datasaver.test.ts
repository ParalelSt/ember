// @vitest-environment node
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

// Data saver (`?quality=low`, lib/dataSaver): the small copy is its own file,
// downloaded on demand; a request without the param is exactly as before,
// and a small copy that cannot be had falls back to the full one.

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-saver-'));
const ID = 'saverVid001';
const fullPath = path.join(dir, `${ID}.m4a`);
const lowPath = path.join(dir, `${ID}.low.webm`);
fs.writeFileSync(fullPath, 'FULL-AUDIO');
fs.writeFileSync(lowPath, 'LOW-AUDIO');

type Opts = { prefetch?: boolean; quality?: 'default' | 'low' };
const ensureDownloaded = vi.fn<(id: string, opts?: Opts) => Promise<string>>();
let lowOnDisk = false;
let fullOnDisk = false;
vi.mock('@/lib/sources/youtube', () => ({
  ensureDownloaded: (id: string, opts?: Opts) => ensureDownloaded(id, opts),
  findCachedFile: (_id: string, quality = 'default') => (quality === 'low' ? (lowOnDisk ? lowPath : null) : fullOnDisk ? fullPath : null),
  hasCachedStreamUrl: () => false,
  invalidateStreamUrl: () => {},
  isDownloading: () => false,
  isTooLargeError: () => false,
  isUnavailableError: () => false,
  resolveStreamUrl: vi.fn(),
}));
vi.mock('@/lib/auth', () => ({ verifiedUserId: async () => 'saver-member' }));
vi.mock('@/lib/streamCache', () => ({ queueCacheWarm: vi.fn() }));
vi.mock('@/lib/trackAvailability', () => ({
  clearTrackUnavailable: vi.fn(),
  listUnavailableIds: async () => new Set<string>(), freshUnavailableMark: async () => null,
  markTrackUnavailable: vi.fn(async () => {}),
}));
vi.mock('@/lib/sources/youtubeReplacement', () => ({ getReplacementVideoId: async () => null, replacementVideoId: async () => null }));
vi.mock('@/lib/logger/withRequestLog', () => ({ withRequestLog: (_r: string, h: unknown) => h }));
vi.mock('@/lib/logger/server', () => ({ serverLogger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

const { GET } = await import('./route');
const { _resetFailureMemo } = await import('@/lib/sources/failureMemo');

let seq = 0;
function get(query: string) {
  seq += 1;
  const req = new NextRequest(`http://localhost/api/youtube/stream/${ID}${query}`, { headers: { 'x-forwarded-for': `10.9.0.${seq}` } });
  return GET(req, { params: Promise.resolve({ videoId: ID }) } as never);
}

beforeEach(() => {
  _resetFailureMemo();
  ensureDownloaded.mockReset();
  lowOnDisk = false;
  fullOnDisk = false;
});

afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('GET /api/youtube/stream/[videoId]?quality=low', () => {
  it('without the param nothing changes: the full copy, downloaded as before', async () => {
    ensureDownloaded.mockResolvedValue(fullPath);
    const res = await get('');
    expect(await res.text()).toBe('FULL-AUDIO');
    expect(ensureDownloaded).toHaveBeenCalledTimes(1);
    expect(ensureDownloaded).toHaveBeenCalledWith(ID, undefined);
  });

  it('serves the small copy on disk', async () => {
    lowOnDisk = true;
    fullOnDisk = true;
    const res = await get('?quality=low');
    expect(res.headers.get('content-type')).toBe('audio/webm');
    expect(await res.text()).toBe('LOW-AUDIO');
    expect(ensureDownloaded).not.toHaveBeenCalled();
  });

  it('downloads the small copy when it is not on disk, prefetches included', async () => {
    ensureDownloaded.mockResolvedValue(lowPath);
    const res = await get('?prefetch=1&quality=low');
    expect(await res.text()).toBe('LOW-AUDIO');
    expect(ensureDownloaded).toHaveBeenCalledWith(ID, { prefetch: true, quality: 'low' });
  });

  it('falls back to the full copy when the small one cannot be had', async () => {
    fullOnDisk = true;
    ensureDownloaded.mockRejectedValue(new Error('no such format'));
    const res = await get('?quality=low');
    expect(await res.text()).toBe('FULL-AUDIO');
  });
});
