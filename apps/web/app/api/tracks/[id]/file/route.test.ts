// @vitest-environment node
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

// "Save song file": the song as one tagged audio file, members only, on a
// budget of its own. The builder itself (ffmpeg) is tested in
// lib/saveFile/build.test.ts; here it is a stub that hands back a file.

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-file-route-'));
const cached = path.join(dir, 'cachedfile1.m4a');
fs.writeFileSync(cached, 'SOURCE');
const built = path.join(dir, 'built.m4a');
fs.writeFileSync(built, 'TAGGED-AUDIO');
const uploadFile = path.join(dir, 'up.mp3');
fs.writeFileSync(uploadFile, 'UPLOAD-MP3');

let downloading = false;
const ensureDownloaded = vi.fn<(id: string) => Promise<string>>(async () => cached);
vi.mock('@/lib/sources/youtube', () => ({
  MUSIC_DIR: dir,
  ensureDownloaded: (id: string) => ensureDownloaded(id),
  findCachedFile: (id: string) => (id.startsWith('cached') ? cached : null),
  isDownloading: () => downloading,
  isTooLargeError: (e: unknown) => (e as { tooLarge?: boolean } | undefined)?.tooLarge === true,
  isUnavailableError: (e: unknown) => (e as { status?: number } | undefined)?.status === 410,
}));
const buildSaveFile = vi.fn<(input: unknown) => Promise<string>>(async () => built);
vi.mock('@/lib/saveFile/build', async (orig) => ({
  ...(await orig<typeof import('@/lib/saveFile/build')>()),
  buildSaveFile: (input: unknown) => buildSaveFile(input),
}));
let member: string | null = 'user1';
vi.mock('@/lib/auth', () => ({ verifiedUserId: async () => member }));
const readUpload = vi.fn<(id: string) => Promise<Record<string, unknown> | null>>(async () => ({ id: 'up1', filename: 'up.mp3', title: 'Own Song', artist: 'Me' }));
vi.mock('@/lib/uploads/record', () => ({ readUpload: (id: string) => readUpload(id) }));
vi.mock('@/lib/uploads', async (orig) => ({
  ...(await orig<typeof import('@/lib/uploads')>()),
  resolveUploadPath: (name: string) => (name === 'up.mp3' ? uploadFile : null),
}));
vi.mock('@/lib/logger/withRequestLog', () => ({ withRequestLog: (_r: string, h: unknown) => h }));
vi.mock('@/lib/logger/server', () => ({ serverLogger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

const { GET } = await import('./route');
const { _resetBuckets } = await import('@/lib/rateLimit');
const { BusyError } = await import('@/lib/semaphore');
const { SAVE_JOB_TIMING, _resetSaveJobs } = await import('@/lib/saveFile/jobs');
const { _resetSaveCharges } = await import('@/lib/downloadAccess');

function get(id: string, query = '', headers: Record<string, string> = {}) {
  const req = new NextRequest(`http://localhost/api/tracks/${encodeURIComponent(id)}/file${query}`, { headers });
  return GET(req, { params: Promise.resolve({ id }) } as never);
}
const TAGS = '?title=One%20More%20Time&artist=Daft%20Punk&album=Discovery&art=https%3A%2F%2Fi.ytimg.com%2Fvi%2Fx%2Fhq.jpg';

beforeEach(() => {
  _resetBuckets();
  _resetSaveJobs();
  _resetSaveCharges();
  SAVE_JOB_TIMING.waitMs = 200;
  member = 'user1';
  downloading = false;
  ensureDownloaded.mockReset().mockResolvedValue(cached);
  buildSaveFile.mockReset().mockResolvedValue(built);
  readUpload.mockClear();
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('GET /api/tracks/[id]/file', () => {
  it('signed out is 401 and builds nothing', async () => {
    member = null;
    const res = await get('youtube:cachedfile1', TAGS);
    expect(res.status).toBe(401);
    expect(buildSaveFile).not.toHaveBeenCalled();
  });

  it('a song with no file to give is 404', async () => {
    for (const id of ['jamendo:123', 'station:abc', 'youtube:short', 'upload:../../etc']) {
      expect((await get(id)).status).toBe(404);
    }
  });

  it('a song on the host: the tagged file, as an attachment named Artist - Title.m4a', async () => {
    const res = await get('youtube:cachedfile1', TAGS);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('TAGGED-AUDIO');
    expect(res.headers.get('content-type')).toBe('audio/mp4');
    expect(res.headers.get('content-disposition')).toContain("filename*=UTF-8''Daft%20Punk%20-%20One%20More%20Time.m4a");
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(ensureDownloaded).not.toHaveBeenCalled();
    expect(buildSaveFile).toHaveBeenCalledWith(expect.objectContaining({
      videoId: 'cachedfile1',
      source: cached,
      tags: { title: 'One More Time', artist: 'Daft Punk', album: 'Discovery' },
      coverUrl: 'https://i.ytimg.com/vi/x/hq.jpg',
      musicDir: dir,
    }));
  });

  it('answers a Range request (a native downloader may resume)', async () => {
    const res = await get('youtube:cachedfile1', TAGS, { range: 'bytes=0-5' });
    expect(res.status).toBe(206);
    expect(await res.text()).toBe('TAGGED');
  });

  it('a song not on the host yet is fetched first', async () => {
    const res = await get('youtube:coldsong001', TAGS);
    expect(res.status).toBe(200);
    expect(ensureDownloaded).toHaveBeenCalledWith('coldsong001');
  });

  it('30 songs an hour per member, then 429 with Retry-After', async () => {
    for (let i = 0; i < 30; i++) expect((await get(`youtube:cached${String(i).padStart(5, '0')}`, TAGS)).status).toBe(200);
    const res = await get('youtube:cached99999', TAGS);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    // Another member has a budget of their own.
    member = 'user2';
    expect((await get('youtube:cachedfile1', TAGS)).status).toBe(200);
  });

  it('asking for the same song again (a retry, a poll) is not another save', async () => {
    for (let i = 0; i < 40; i++) expect((await get('youtube:cachedfile1', TAGS)).status).toBe(200);
  });

  it('a slow build answers 202 "building" and the client comes back for the file', async () => {
    let finish: (f: string) => void = () => {};
    buildSaveFile.mockImplementationOnce(() => new Promise<string>((r) => { finish = r; }));
    const first = await get('youtube:cachedfile1', TAGS);
    expect(first.status).toBe(202);
    expect(first.headers.get('retry-after')).toBe('3');
    expect((await first.json()).status).toBe('building');
    // Asked again while it runs: the same build, not a second one.
    expect((await get('youtube:cachedfile1', TAGS)).status).toBe(202);
    finish(built);
    const done = await get('youtube:cachedfile1', TAGS);
    expect(done.status).toBe(200);
    expect(await done.text()).toBe('TAGGED-AUDIO');
    expect(buildSaveFile).toHaveBeenCalledTimes(1);
  });

  it('ready=1 says whether the file is ready without sending it', async () => {
    let finish: (f: string) => void = () => {};
    buildSaveFile.mockImplementationOnce(() => new Promise<string>((r) => { finish = r; }));
    expect((await get('youtube:cachedfile1', `${TAGS}&ready=1`)).status).toBe(202);
    finish(built);
    const ready = await get('youtube:cachedfile1', `${TAGS}&ready=1`);
    expect(ready.status).toBe(200);
    expect(ready.headers.get('content-type')).toMatch(/json/);
    expect(await ready.json()).toEqual({ status: 'ready', type: 'audio/mp4' });
  });

  it('a build that fails while nobody waits is reported on the next ask, then tried again', async () => {
    let fail: (e: Error) => void = () => {};
    buildSaveFile.mockImplementationOnce(() => new Promise<string>((_r, j) => { fail = j; }));
    expect((await get('youtube:cachedfile1', TAGS)).status).toBe(202);
    fail(new Error('ffmpeg failed'));
    await new Promise((r) => setTimeout(r, 0));
    expect((await get('youtube:cachedfile1', TAGS)).status).toBe(502);
    expect((await get('youtube:cachedfile1', TAGS)).status).toBe(200);
  });

  it('busy host is 503 with Retry-After; a gone song 410; a failure 502', async () => {
    buildSaveFile.mockRejectedValueOnce(new BusyError(20));
    const busy = await get('youtube:cachedfile1', TAGS);
    expect(busy.status).toBe(503);
    expect(busy.headers.get('retry-after')).toBe('20');

    ensureDownloaded.mockRejectedValueOnce(Object.assign(new Error('Video unavailable'), { status: 410 }));
    expect((await get('youtube:coldsong002', TAGS)).status).toBe(410);

    buildSaveFile.mockRejectedValueOnce(new Error('ffmpeg failed'));
    const broke = await get('youtube:cachedfile1', TAGS);
    expect(broke.status).toBe(502);
    expect((await broke.json()).error).toMatch(/Couldn't make the song file/);
  });

  it('a member upload is served as it is, with its own extension', async () => {
    const res = await get('upload:up1', '?title=Own%20Song&artist=Me');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('UPLOAD-MP3');
    expect(res.headers.get('content-type')).toBe('audio/mpeg');
    expect(res.headers.get('content-disposition')).toContain("filename*=UTF-8''Me%20-%20Own%20Song.mp3");
    expect(buildSaveFile).not.toHaveBeenCalled();
  });

  it('an upload answers ready=1 too, with its own type', async () => {
    const res = await get('upload:up1', '?ready=1');
    expect(await res.json()).toEqual({ status: 'ready', type: 'audio/mpeg' });
  });

  it('an upload takes its name from its record when the request has none', async () => {
    const res = await get('upload:up1');
    expect(res.headers.get('content-disposition')).toContain('Me%20-%20Own%20Song.mp3');
  });

  it('an upload whose record or file is gone is 404', async () => {
    readUpload.mockResolvedValueOnce(null);
    expect((await get('upload:up2')).status).toBe(404);
    readUpload.mockResolvedValueOnce({ id: 'up3', filename: 'missing.mp3' });
    expect((await get('upload:up3')).status).toBe(404);
  });
});
