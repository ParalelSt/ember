// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('@/lib/logger/server', () => ({ serverLogger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

const {
  AAC_BITRATE,
  buildSaveFile,
  cleanTag,
  copiesAudio,
  fetchCover,
  ffmpegArgs,
  readySaveFile,
  saveFilePath,
  saveKey,
  SAVE_DIR_NAME,
  SAVE_FILE_RE,
  sweepSaveFiles,
  trimSaveFiles,
} = await import('./build');
const { downloadGate } = await import('@/lib/downloadGate');

const tags = { title: 'Song', artist: 'Band', album: 'Record' };

const COVER = { file: '/c.jpg', format: 'jpeg_pipe' as const };

describe('ffmpegArgs', () => {
  it('copies AAC as it is: the quality streaming plays', () => {
    const a = ffmpegArgs({ input: '/m/abc.m4a', cover: null, output: '/o.part', tags });
    expect(a.join(' ')).toContain('-c:a copy');
    expect(a).not.toContain('aac');
    expect(a).not.toContain('-c:v');
  });

  it('converts Opus or MP3 to AAC once', () => {
    for (const input of ['/m/abc.webm', '/m/abc.opus', '/m/abc.mp3']) {
      const a = ffmpegArgs({ input, cover: null, output: '/o.part', tags }).join(' ');
      expect(a).toContain(`-c:a aac -b:a ${AAC_BITRATE}`);
    }
  });

  it('a cover becomes attached art, sized down', () => {
    const a = ffmpegArgs({ input: '/m/abc.m4a', cover: COVER, output: '/o.part', tags }).join(' ');
    expect(a).toContain('-i /c.jpg');
    expect(a).toContain('-map 1:v:0');
    expect(a).toContain('-disposition:v:0 attached_pic');
    expect(a).toMatch(/scale=600:600/);
  });

  it('every input is a local file of a known format: no protocol, no guessing', () => {
    const a = ffmpegArgs({ input: '/m/abc.m4a', cover: COVER, output: '/o.part', tags });
    const inputs = a.flatMap((x, i) => (x === '-i' ? [i] : []));
    expect(inputs).toHaveLength(2);
    for (const i of inputs) {
      const before = a.slice(0, i);
      expect(before.lastIndexOf('-protocol_whitelist')).toBeGreaterThan(before.lastIndexOf('-i'));
      expect(a[before.lastIndexOf('-protocol_whitelist') + 1]).toBe('file');
    }
    // The cover's demuxer is the one its bytes were checked for.
    expect(a.join(' ')).toContain('-f jpeg_pipe -i /c.jpg');
  });

  it('writes only the given tags, as separate arguments', () => {
    const a = ffmpegArgs({ input: '/m/abc.m4a', cover: null, output: '/o.part', tags: { title: 'A; rm -rf /', artist: 'B', album: null } });
    expect(a).toContain('-map_metadata');
    expect(a).toContain('title=A; rm -rf /');
    expect(a).toContain('artist=B');
    expect(a.some((x) => x.startsWith('album='))).toBe(false);
    expect(a.slice(-3)).toEqual(['-f', 'mp4', '/o.part']);
  });

  it('copiesAudio', () => {
    expect(copiesAudio('.m4a')).toBe(true);
    expect(copiesAudio('mp4')).toBe(true);
    expect(copiesAudio('.webm')).toBe(false);
  });
});

describe('cleanTag, saveKey and the file name', () => {
  it('cleanTag strips control characters and bounds length', () => {
    expect(cleanTag(' a\u0000b\n c ')).toBe('a b c');
    expect(cleanTag('x'.repeat(500))).toHaveLength(200);
    expect(cleanTag(null)).toBe('');
  });

  it('one file per song, whatever the tags: the key tells the tags apart', () => {
    expect(saveFilePath('/m', 'abcdefghijk')).toBe(path.join('/m', SAVE_DIR_NAME, 'abcdefghijk.m4a'));
    expect(path.basename(saveFilePath('/m', 'abcdefghijk'))).toMatch(SAVE_FILE_RE);
    const a = saveKey(tags, null);
    expect(saveKey(tags, null)).toBe(a);
    expect(saveKey({ ...tags, title: 'Other' }, null)).not.toBe(a);
    expect(saveKey(tags, 'https://i.ytimg.com/x.jpg')).not.toBe(a);
  });
});

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);

describe('fetchCover', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-cover-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const okImage = (body: Buffer | string = JPEG, type = 'image/jpeg') =>
    vi.fn(async () => new Response(new Uint8Array(Buffer.from(body)), { headers: { 'content-type': type } }));

  it('only the cover hosts, never anything else', async () => {
    const fetcher = okImage();
    expect(await fetchCover('http://169.254.169.254/latest', path.join(dir, 'a'), fetcher as never)).toBeNull();
    expect(await fetchCover('https://evil.example/x.jpg', path.join(dir, 'a'), fetcher as never)).toBeNull();
    expect(await fetchCover(null, path.join(dir, 'a'), fetcher as never)).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('writes an image from an allowed host and says which kind its bytes are', async () => {
    const dest = path.join(dir, 'b');
    expect(await fetchCover('https://lh3.googleusercontent.com/x=w544-h544', dest, okImage() as never)).toBe('jpeg_pipe');
    expect(fs.readFileSync(dest)).toEqual(JPEG);
    expect(await fetchCover('https://i.ytimg.com/vi/x/hq.jpg', dest, okImage(PNG) as never)).toBe('png_pipe');
    expect(await fetchCover('https://i.ytimg.com/vi/x/hq.jpg', dest, okImage(WEBP, 'image/webp') as never)).toBe('webp_pipe');
  });

  it('refuses something that is not an image by its bytes, or too big', async () => {
    const html = vi.fn(async () => new Response('<html>', { headers: { 'content-type': 'text/html' } }));
    expect(await fetchCover('https://i.ytimg.com/vi/x/hq.jpg', path.join(dir, 'c'), html as never)).toBeNull();
    // Says image/jpeg, is not one (an HLS playlist, an SVG, anything else).
    expect(await fetchCover('https://i.ytimg.com/vi/x/hq.jpg', path.join(dir, 'c'), okImage('#EXTM3U\nfile:///etc/passwd') as never)).toBeNull();
    const huge = okImage(Buffer.concat([JPEG, Buffer.alloc(3 * 1024 * 1024)]));
    expect(await fetchCover('https://i.ytimg.com/vi/x/hq.jpg', path.join(dir, 'd'), huge as never)).toBeNull();
  });
});

describe('trimSaveFiles', () => {
  it('keeps the folder under its cap, least recently asked for first', () => {
    const music = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-trim-'));
    const dir = path.join(music, SAVE_DIR_NAME);
    fs.mkdirSync(dir);
    const put = (id: string, ageDays: number, bytes = 100) => {
      const f = path.join(dir, `${id}.m4a`);
      fs.writeFileSync(f, Buffer.alloc(bytes));
      fs.writeFileSync(`${f}.key`, 'k');
      const t = new Date(Date.now() - ageDays * 86_400_000);
      fs.utimesSync(f, t, t);
    };
    put('aaaaaaaaaaa', 5);
    put('bbbbbbbbbbb', 1);
    put('ccccccccccc', 3);
    put('ddddddddddd', 9);
    const r = trimSaveFiles(music, 250, [path.join(dir, 'ddddddddddd.m4a')]);
    expect(r).toEqual({ deletedFiles: 2, freedBytes: 200 });
    // The oldest is kept because it was just built; then the next oldest go.
    expect(fs.readdirSync(dir).sort()).toEqual(['bbbbbbbbbbb.m4a', 'bbbbbbbbbbb.m4a.key', 'ddddddddddd.m4a', 'ddddddddddd.m4a.key']);
    fs.rmSync(music, { recursive: true, force: true });
  });
});

describe('sweepSaveFiles', () => {
  it('deletes built files nobody asked for in 30 days, and dead leftovers', () => {
    const music = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-sweep-'));
    const dir = path.join(music, SAVE_DIR_NAME);
    fs.mkdirSync(dir);
    const old = new Date(Date.now() - 40 * 86_400_000);
    const write = (name: string, when?: Date) => {
      fs.writeFileSync(path.join(dir, name), 'xxxx');
      if (when) fs.utimesSync(path.join(dir, name), when, when);
    };
    write('abcdefghijk.m4a', old);
    write('abcdefghijk.m4a.key', old);
    write('abcdefghijl.m4a');
    write('abcdefghijl.m4a.key', old);
    write('abcdefghijm.m4a.part', old);
    write('notours.txt', old);

    const dry = sweepSaveFiles(music, { dryRun: true });
    expect(dry.deletedFiles).toBe(2);
    expect(fs.readdirSync(dir)).toHaveLength(6);

    const done = sweepSaveFiles(music);
    expect(done).toEqual({ deletedFiles: 2, freedBytes: 8 });
    // A song's key goes with it, and only with it.
    expect(fs.readdirSync(dir).sort()).toEqual(['abcdefghijl.m4a', 'abcdefghijl.m4a.key', 'notours.txt']);
    fs.rmSync(music, { recursive: true, force: true });
  });

  it('no folder yet is nothing to do', () => {
    expect(sweepSaveFiles(path.join(os.tmpdir(), 'ember-none-'))).toEqual({ deletedFiles: 0, freedBytes: 0 });
  });
});

// The real thing: ffmpeg writes the tags and the cover, and they read back.
function findFfmpeg(): string | null {
  for (const bin of [process.env.FFMPEG_BIN, path.resolve(process.cwd(), '../../.venv/bin/ffmpeg'), 'ffmpeg']) {
    if (!bin) continue;
    const r = spawnSync(bin, ['-version'], { encoding: 'utf8' });
    if (r.status === 0) return bin;
  }
  return null;
}
const FFMPEG = findFfmpeg();

describe.skipIf(!FFMPEG)('buildSaveFile with a real ffmpeg', () => {
  const music = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-build-'));
  const src = path.join(music, 'abcdefghijk.m4a');
  const opus = path.join(music, 'abcdefghijl.webm');
  const cover = path.join(music, 'cover.jpg');
  beforeAll(() => {
    process.env.FFMPEG_BIN = FFMPEG!;
    const run = (args: string[]) => {
      const r = spawnSync(FFMPEG!, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
      if (r.status !== 0) throw new Error(String(r.stderr));
    };
    run(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'aac', '-b:a', '128k', src]);
    run(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'libopus', '-b:a', '96k', opus]);
    run(['-f', 'lavfi', '-i', 'color=c=red:s=800x450', '-frames:v', '1', cover]);
  });
  afterAll(() => fs.rmSync(music, { recursive: true, force: true }));

  const withCover = async (_url: string | null, dest: string) => {
    fs.copyFileSync(cover, dest);
    return 'jpeg_pipe' as const;
  };
  const noCover = async () => null;
  const ART = 'https://i.ytimg.com/x.jpg';

  it('an m4a with title, artist, album and cover, one audio track', async () => {
    const out = await buildSaveFile(
      { videoId: 'abcdefghijk', source: src, tags: { title: 'Grüße', artist: 'Кино', album: 'Album' }, coverUrl: 'https://i.ytimg.com/x.jpg', musicDir: music },
      { fetchCover: withCover },
    );
    expect(path.dirname(out)).toBe(path.join(music, SAVE_DIR_NAME));
    const { parseFile } = await import('music-metadata');
    const meta = await parseFile(out);
    expect(meta.common.title).toBe('Grüße');
    expect(meta.common.artist).toBe('Кино');
    expect(meta.common.album).toBe('Album');
    expect(meta.common.picture?.[0]?.format).toMatch(/jpeg/);
    expect(meta.format.codec).toMatch(/AAC/i);
    expect(meta.format.duration).toBeGreaterThan(1.5);
    // The picture is the m4a's covr art, not a video track.
    expect(meta.format.trackInfo?.length ?? 1).toBe(1);
    // Built once: asked again, the same file, ready without a build.
    const key = saveKey({ title: 'Grüße', artist: 'Кино', album: 'Album' }, ART);
    expect(readySaveFile(music, 'abcdefghijk', key)).toBe(out);
    // No leftovers beside it: the file and its key.
    expect(fs.readdirSync(path.dirname(out)).sort()).toEqual(['abcdefghijk.m4a', 'abcdefghijk.m4a.key']);
  });

  it('other tags rebuild over the same file: one file per song', async () => {
    const out = await buildSaveFile(
      { videoId: 'abcdefghijk', source: src, tags: { title: 'Renamed', artist: 'Кино', album: null }, coverUrl: ART, musicDir: music },
      { fetchCover: withCover },
    );
    expect(out).toBe(saveFilePath(music, 'abcdefghijk'));
    const { parseFile } = await import('music-metadata');
    expect((await parseFile(out)).common.title).toBe('Renamed');
    expect(readySaveFile(music, 'abcdefghijk', saveKey({ title: 'Grüße', artist: 'Кино', album: 'Album' }, ART))).toBeNull();
    expect(fs.readdirSync(path.dirname(out)).filter((n) => n.startsWith('abcdefghijk'))).toHaveLength(2);
  });

  it('a build whose cover failed is served but not kept as the finished file', async () => {
    const t = { title: 'NoCover', artist: 'A', album: null };
    const out = await buildSaveFile({ videoId: 'abcdefghijm', source: src, tags: t, coverUrl: ART, musicDir: music }, { fetchCover: noCover });
    expect(fs.existsSync(out)).toBe(true);
    expect(readySaveFile(music, 'abcdefghijm', saveKey(t, ART))).toBeNull();
    // No cover asked for: nothing missing, kept.
    const out2 = await buildSaveFile({ videoId: 'abcdefghijm', source: src, tags: t, coverUrl: null, musicDir: music }, { fetchCover: noCover });
    expect(readySaveFile(music, 'abcdefghijm', saveKey(t, null))).toBe(out2);
  });

  it('saves have a lane of their own: a host busy with plays still builds', async () => {
    const held: (() => void)[] = [];
    for (let r = downloadGate.tryAcquireIdle(); r; r = downloadGate.tryAcquireIdle()) held.push(r);
    expect(held.length).toBeGreaterThan(0);
    const acquire = vi.spyOn(downloadGate, 'acquire');
    try {
      const out = await buildSaveFile(
        { videoId: 'abcdefghijn', source: src, tags: { title: 'Lane', artist: 'A', album: null }, coverUrl: null, musicDir: music },
        { fetchCover: noCover },
      );
      expect(fs.existsSync(out)).toBe(true);
      expect(acquire).not.toHaveBeenCalled();
    } finally {
      acquire.mockRestore();
      held.forEach((r) => r());
    }
  });

  it('an Opus source comes out as AAC', async () => {
    const out = await buildSaveFile(
      { videoId: 'abcdefghijl', source: opus, tags: { title: 'T', artist: 'A', album: null }, coverUrl: null, musicDir: music },
      { fetchCover: noCover },
    );
    const { parseFile } = await import('music-metadata');
    const meta = await parseFile(out);
    expect(meta.format.codec).toMatch(/AAC/i);
    expect(meta.common.title).toBe('T');
    expect(meta.common.picture).toBeUndefined();
  });
});
