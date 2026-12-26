import 'server-only';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { artProxyTarget, ART_MAX_BYTES } from '@/lib/artProxy';
import { createDownloadGate, type DownloadGate, type Release } from '@/lib/downloadGate';
import { serverLogger } from '@/lib/logger/server';
import { TAG_MAX } from './fileName';

/** The host side of "Save song file": the song's audio as one `.m4a` with
 *  its title, artist, album and cover inside, built with ffmpeg and kept
 *  beside the cached audio (`<MUSIC_DIR>/save-files/<videoId>.m4a`, one file
 *  per song, with `<videoId>.m4a.key` naming the tags it was built with)
 *  until nobody has asked for it for a while (lib/cleanup.ts) or the folder
 *  is over its cap (least recently asked for goes first). The cached audio
 *  itself is never changed.
 *
 *  Quality stays what streaming plays: an m4a (AAC) source is copied as it
 *  is, only a WebM/Opus or MP3 source is converted to AAC, at 192 kbps,
 *  above what those sources carry. */

export const SAVE_DIR_NAME = 'save-files';
/** A built file nobody asked for in this long is deleted (it can be built
 *  again). */
export const SAVE_FILE_KEEP_DAYS = 30;
/** Bitrate of a converted (non-AAC) source. */
export const AAC_BITRATE = '192k';
/** Cover side, in pixels: big enough for a lock screen, small enough that
 *  the cover never costs more than a few seconds of audio. */
export const COVER_PX = 600;
const FFMPEG_TIMEOUT_MS = 120_000;
const COVER_TIMEOUT_MS = 10_000;
/** A build waits this long for its lane, then fails busy. The client polls
 *  meanwhile (the route answers 202), so this can be long. */
const GATE_WAIT_MS = 5 * 60_000;
const GATE_MAX_WAITING = 16;
/** The whole save-files folder stays under this (SAVE_FILES_MAX_BYTES
 *  overrides): 2 GB is a few hundred songs. */
export const SAVE_FILES_MAX_BYTES = Number(process.env.SAVE_FILES_MAX_BYTES) > 0
  ? Number(process.env.SAVE_FILES_MAX_BYTES)
  : 2 * 1024 * 1024 * 1024;

/** Save builds have a lane of their own, one at a time: they never take a
 *  download slot a listener's play is waiting for. (A song not on the host
 *  yet is still fetched through the download gate, like any play.) */
const SAVE_GATE_KEY = Symbol.for('ember.saveFileGate');
const saveGate: DownloadGate = ((globalThis as Record<symbol, unknown>)[SAVE_GATE_KEY] ??=
  createDownloadGate(Number(process.env.SAVE_BUILD_CONCURRENCY) || 1)) as DownloadGate;

export interface SaveTags {
  title: string;
  artist: string;
  album: string | null;
}

/** A tag value as ffmpeg gets it: no control characters, bounded. ffmpeg is
 *  spawned with an argument list (no shell), so nothing here is a command. */
export function cleanTag(s: string | null | undefined): string {
  return (s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, TAG_MAX);
}

/** Whether a source can go into the m4a as it is (AAC already). */
export function copiesAudio(sourceExt: string): boolean {
  const ext = sourceExt.replace(/^\./, '').toLowerCase();
  return ext === 'm4a' || ext === 'mp4';
}

/** The demuxers a cover can go in with: picked from its bytes, never left
 *  to ffmpeg to guess (a "cover" that is really a playlist must not make
 *  ffmpeg open anything else). */
export type CoverFormat = 'jpeg_pipe' | 'png_pipe' | 'webp_pipe';

/** The kind of image these bytes are, or null when they are none of the
 *  three a cover may be. */
export function sniffCover(b: Buffer): CoverFormat | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg_pipe';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png_pipe';
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp_pipe';
  return null;
}

/** Every input is read as a plain local file and nothing else. */
const LOCAL_ONLY = ['-protocol_whitelist', 'file'];

/** The ffmpeg command line for one file. The cover, when there is one,
 *  becomes the m4a's `covr` art (an attached picture, not a video track:
 *  every player, and the desktop app's engine, sees one audio track). */
export function ffmpegArgs(o: { input: string; cover: { file: string; format: CoverFormat } | null; output: string; tags: SaveTags }): string[] {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...LOCAL_ONLY, '-i', o.input];
  if (o.cover) args.push(...LOCAL_ONLY, '-f', o.cover.format, '-i', o.cover.file);
  args.push('-map', '0:a:0');
  if (o.cover) args.push('-map', '1:v:0');
  args.push(...(copiesAudio(path.extname(o.input)) ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', AAC_BITRATE]));
  if (o.cover) {
    args.push(
      '-c:v', 'mjpeg',
      '-vf', `scale=${COVER_PX}:${COVER_PX}:force_original_aspect_ratio=decrease`,
      '-disposition:v:0', 'attached_pic',
    );
  }
  // Only the tags given: nothing the source carried (YouTube's own) leaks in.
  args.push('-map_metadata', '-1');
  const put = (k: string, v: string | null) => {
    const s = cleanTag(v);
    if (s) args.push('-metadata', `${k}=${s}`);
  };
  put('title', o.tags.title);
  put('artist', o.tags.artist);
  put('album', o.tags.album);
  args.push('-movflags', '+faststart', '-f', 'mp4', o.output);
  return args;
}

/** Which tags (and cover) a built file carries: a short hash, kept beside
 *  the file. A song saved under another title is built again, over the same
 *  file, rather than handed out with the wrong name inside. */
export function saveKey(tags: SaveTags, coverUrl: string | null): string {
  return createHash('sha256')
    .update(JSON.stringify([cleanTag(tags.title), cleanTag(tags.artist), cleanTag(tags.album), coverUrl ?? '']))
    .digest('hex')
    .slice(0, 10);
}

/** `<videoId>.m4a`, and nothing else. */
export const SAVE_FILE_RE = /^[A-Za-z0-9_-]{11}\.m4a$/;
const KEY_EXT = '.key';

export function saveFilePath(musicDir: string, videoId: string): string {
  return path.join(musicDir, SAVE_DIR_NAME, `${videoId}.m4a`);
}

/** The built file for this song and key when it is there and whole (its
 *  cover too), touched so it counts as asked for; else null. */
export function readySaveFile(musicDir: string, videoId: string, key: string): string | null {
  const out = saveFilePath(musicDir, videoId);
  try {
    if (fs.readFileSync(out + KEY_EXT, 'utf8') !== key || !fs.statSync(out).isFile()) return null;
  } catch {
    return null;
  }
  const now = new Date();
  try { fs.utimesSync(out, now, now); } catch { /* still served */ }
  return out;
}

const ROOT = path.resolve(process.cwd(), '..', '..');
const PYTHON_BIN = process.env.PYTHON_BIN ?? path.join(ROOT, '.venv/bin/python');

let ffmpegPath: string | null = null;

/** Ember's own ffmpeg: update.sh links the imageio-ffmpeg binary to
 *  `.venv/bin/ffmpeg`; ffmpeg_path.py finds it otherwise; the one on PATH
 *  is the last resort. `FFMPEG_BIN` overrides (tests). */
export function ffmpegBin(): string {
  if (process.env.FFMPEG_BIN) return process.env.FFMPEG_BIN;
  if (ffmpegPath) return ffmpegPath;
  const linked = path.join(path.dirname(PYTHON_BIN), 'ffmpeg');
  if (fs.existsSync(linked)) return (ffmpegPath = linked);
  try {
    const r = spawnSync(PYTHON_BIN, [path.join(ROOT, 'ffmpeg_path.py')], { encoding: 'utf8', timeout: 10_000 });
    const found = r.status === 0 ? r.stdout.trim() : '';
    if (found && fs.existsSync(found)) return (ffmpegPath = found);
  } catch {
    // No Python here: PATH below.
  }
  return 'ffmpeg';
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegBin(), args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('building the song file timed out'));
    }, FFMPEG_TIMEOUT_MS);
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 4000) stderr += d.toString();
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error('ffmpeg could not start', { cause: e }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg failed (${code}): ${stderr.trim().split('\n').pop() ?? ''}`));
    });
  });
}

/** The cover, fetched to `dest`: the demuxer to read it with, or null.
 *  Only the image hosts covers come from (lib/artProxy), never bigger than a
 *  cover, only real JPEG/PNG/WebP bytes, and best effort: a song without its
 *  cover is still the song. */
export async function fetchCover(url: string | null, dest: string, fetcher: typeof fetch = fetch): Promise<CoverFormat | null> {
  const target = artProxyTarget(url);
  if (!target) return null;
  try {
    const res = await fetcher(target, { signal: AbortSignal.timeout(COVER_TIMEOUT_MS), redirect: 'error' });
    if (!res.ok || !(res.headers.get('content-type') ?? '').startsWith('image/')) return null;
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length === 0 || body.length > ART_MAX_BYTES) return null;
    const format = sniffCover(body);
    if (!format) return null;
    await fs.promises.writeFile(dest, body);
    return format;
  } catch {
    return null;
  }
}

/** Builds running now, by song: one build per file at a time. */
const building = new Map<string, Promise<string>>();

export interface BuildInput {
  videoId: string;
  /** The cached audio on disk (lib/sources/youtube findCachedFile). */
  source: string;
  tags: SaveTags;
  coverUrl: string | null;
  musicDir: string;
}

/** The tagged file for this song and these tags, built when it is not there
 *  yet (over the song's file when it carries other tags). Runs in the save
 *  lane, one at a time. A build whose cover was asked for but could not be
 *  had is handed back but not kept as finished: the next save builds again.
 *  Rejects with the gate's BusyError when it waited too long. */
export async function buildSaveFile(input: BuildInput, deps: { fetchCover?: typeof fetchCover } = {}): Promise<string> {
  const key = saveKey(input.tags, input.coverUrl);
  for (;;) {
    const ready = readySaveFile(input.musicDir, input.videoId, key);
    if (ready) return ready;
    const running = building.get(input.videoId);
    if (!running) break;
    // Another build of this song (maybe other tags): after it, look again.
    await running.catch(() => {});
  }
  const job = build(input, key, deps).finally(() => building.delete(input.videoId));
  building.set(input.videoId, job);
  return job;
}

async function build(input: BuildInput, key: string, deps: { fetchCover?: typeof fetchCover }): Promise<string> {
  const out = saveFilePath(input.musicDir, input.videoId);
  const dir = path.dirname(out);
  const release: Release = await saveGate.acquire({ timeoutMs: GATE_WAIT_MS, maxWaiting: GATE_MAX_WAITING });
  const part = `${out}.part`;
  const cover = `${out}.cover`;
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    const format = await (deps.fetchCover ?? fetchCover)(input.coverUrl, cover);
    await runFfmpeg(ffmpegArgs({ input: input.source, cover: format ? { file: cover, format } : null, output: part, tags: input.tags }));
    // The old key goes first: a file and a key that do not match never pass.
    await fs.promises.rm(out + KEY_EXT, { force: true });
    await fs.promises.rename(part, out);
    const coverMissing = !!artProxyTarget(input.coverUrl) && !format;
    if (!coverMissing) await fs.promises.writeFile(out + KEY_EXT, key);
    trimSaveFiles(input.musicDir, SAVE_FILES_MAX_BYTES, [out]);
    return out;
  } catch (e) {
    serverLogger.error('save-file', 'could not build the song file', { videoId: input.videoId }, e);
    throw e;
  } finally {
    release();
    await fs.promises.rm(part, { force: true }).catch(() => {});
    await fs.promises.rm(cover, { force: true }).catch(() => {});
  }
}

/** Built files with their size and last use, oldest first. */
function builtFiles(dir: string): { file: string; size: number; mtimeMs: number }[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => SAVE_FILE_RE.test(n))
    .flatMap((n) => {
      const file = path.join(dir, n);
      try {
        const st = fs.statSync(file);
        return [{ file, size: st.size, mtimeMs: st.mtimeMs }];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.mtimeMs - b.mtimeMs);
}

function isBuilding(file: string): boolean {
  return building.has(path.basename(file, '.m4a'));
}

/** Keeps the folder under `capBytes`: the least recently asked for go
 *  first, never one in `keep` or being built. */
export function trimSaveFiles(musicDir: string, capBytes: number, keep: string[] = []): { deletedFiles: number; freedBytes: number } {
  const files = builtFiles(path.join(musicDir, SAVE_DIR_NAME));
  let total = files.reduce((n, f) => n + f.size, 0);
  const result = { deletedFiles: 0, freedBytes: 0 };
  for (const f of files) {
    if (total <= capBytes) break;
    if (keep.includes(f.file) || isBuilding(f.file)) continue;
    try {
      fs.rmSync(f.file + KEY_EXT, { force: true });
      fs.unlinkSync(f.file);
      total -= f.size;
      result.deletedFiles += 1;
      result.freedBytes += f.size;
    } catch (e) {
      serverLogger.error('save-file', 'could not trim a song file', { file: f.file }, e);
    }
  }
  return result;
}

/** Deletes built files nobody asked for in SAVE_FILE_KEEP_DAYS (with their
 *  keys), keys whose file is gone, and leftovers of a build that died. For
 *  lib/cleanup.ts. */
export function sweepSaveFiles(musicDir: string, opts: { dryRun?: boolean; nowMs?: number } = {}): { deletedFiles: number; freedBytes: number } {
  const dir = path.join(musicDir, SAVE_DIR_NAME);
  const result = { deletedFiles: 0, freedBytes: 0 };
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return result;
  }
  const now = opts.nowMs ?? Date.now();
  const cutoff = now - SAVE_FILE_KEEP_DAYS * 86_400_000;
  // A part file older than an hour is a build that died, not one running.
  const partCutoff = now - 3_600_000;
  const present = new Set(names);
  for (const name of names) {
    const file = path.join(dir, name);
    const built = SAVE_FILE_RE.test(name);
    const leftover = /\.(part|cover)$/.test(name);
    if (!built && !leftover) {
      // A key whose song is gone goes too (not counted: a few bytes).
      if (name.endsWith(KEY_EXT) && SAVE_FILE_RE.test(name.slice(0, -KEY_EXT.length)) && !present.has(name.slice(0, -KEY_EXT.length)) && !opts.dryRun) {
        fs.rmSync(file, { force: true });
      }
      continue;
    }
    if (built && isBuilding(file)) continue;
    try {
      const stat = fs.statSync(file);
      if (stat.mtimeMs >= (built ? cutoff : partCutoff)) continue;
      if (!opts.dryRun) {
        if (built) fs.rmSync(file + KEY_EXT, { force: true });
        fs.unlinkSync(file);
      }
      result.deletedFiles += 1;
      result.freedBytes += stat.size;
    } catch (e) {
      serverLogger.error('cleanup', 'could not delete a song file', { file }, e);
    }
  }
  return result;
}
