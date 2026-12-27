import 'server-only';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import type { Track } from '@/types/track';
import type { SearchAlbum, SearchArtist } from '@/lib/search/types';
import { redactSecrets } from '@/lib/import/redact';
import { serverLogger } from '@/lib/logger/server';
import { parseMusicCheck, type MusicCheck, type RawMusicCheck } from '@/lib/import/musicCheck';
import { downloadGate, type Release } from '@/lib/downloadGate';
import { BusyError, createSemaphore, type Semaphore } from '@/lib/semaphore';
import { exceedsMediaLimits, isTooLargeMessage } from '@/lib/mediaLimits';
import { gainForMeasurement } from '@/lib/loudnessPolicy';
import { createTtlMemo } from '@/lib/ttlMemo';
import { forgetDownloadFailure, forgetFailure, recentFailure, rememberUnavailable } from '@/lib/sources/failureMemo';
import { pickBestLyricsCandidate, scoreLyricsCandidate, LYRICS_MATCH_THRESHOLD } from '@/lib/lyrics/match';
import { createLyricsDiskCache, defaultLyricsCacheDir, type LyricsDiskCache } from '@/lib/lyricsDiskCache';
import {
  createPythonPool,
  WorkerTimeoutError,
  WorkerUnavailableError,
  type PythonPool,
  type WorkerAnswer,
} from '@/lib/sources/pythonWorker';

// apps/web is one level deeper than the old apps/api in workspace layout,
// but both resolve to the same spotify-clone root.
const ROOT = path.resolve(process.cwd(), '..', '..');

const PYTHON_BIN = process.env.PYTHON_BIN ?? path.join(ROOT, '.venv/bin/python');
const PLAYER_SCRIPT = process.env.PLAYER_SCRIPT ?? path.join(ROOT, 'player.py');
export const MUSIC_DIR = process.env.MUSIC_DIR ?? path.join(ROOT, 'my_music');

const CACHE_EXTS = ['.m4a', '.webm', '.opus', '.mp3', '.mp4'] as const;

/** Which copy of a song: the full one, or the listener's Data saver copy
 *  (YouTube's ~70 kbps Opus, player.py QUALITY_FORMATS), stored beside it
 *  as `<videoId>.low.<ext>`. */
export type AudioQuality = 'default' | 'low';

const stemFor = (videoId: string, quality: AudioQuality) => (quality === 'low' ? `${videoId}.low` : videoId);

export function findCachedFile(videoId: string, quality: AudioQuality = 'default'): string | null {
  for (const ext of CACHE_EXTS) {
    const p = path.join(MUSIC_DIR, `${stemFor(videoId, quality)}${ext}`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export type UnavailableReason = 'removed' | 'private' | 'geo' | 'members' | 'terminated' | 'age' | 'unavailable';

/** YouTube's mood, not the video's fate. Checked FIRST, and an unknown
 *  message is transient too: a wrong "unavailable" hides a song from everyone,
 *  a wrong "transient" only costs one more failed play. The rate limit starts
 *  with "Video unavailable. This content isn't available, try again later",
 *  so it must be caught here before the unavailable rules see it.
 *
 *  "Sign in to confirm your age" is NOT here: the host never signs in to
 *  YouTube (no cookies, on purpose), so an age-gated video can never play
 *  on it and is answered like any other gone video (the 'age' rule below).
 *  "Sign in to confirm you're not a bot" stays transient. */
const TRANSIENT_RE = /HTTP Error \d{3}|not a bot|timed out|Connection reset|Remote end closed|unable to download|Unable to extract|Failed to extract|Requested format is not available|nsig|Temporary failure|Name or service not known|try again later|rate-limited/i;

const UNAVAILABLE_RULES: [RegExp, UnavailableReason][] = [
  [/account associated with this video has been terminated/i, 'terminated'],
  // yt-dlp: "Sign in to confirm your age. Use --cookies-from-browser ...",
  // or YouTube's own "This video may be inappropriate for some users".
  [/confirm your age|age[- ]restricted|inappropriate for some users/i, 'age'],
  [/removed by the uploader|has been removed|copyright claim|Terms of Service/i, 'removed'],
  [/Private video|This video is private/i, 'private'],
  [/not available in your country|not made this video available/i, 'geo'],
  [/members-only|channel's members/i, 'members'],
  [/Video unavailable|This video is unavailable|This video is not available|video\b.*does not exist/i, 'unavailable'],
];

export function classifyYtdlpFailure(message: string): UnavailableReason | null {
  if (TRANSIENT_RE.test(message)) return null;
  for (const [re, reason] of UNAVAILABLE_RULES) if (re.test(message)) return reason;
  return null;
}

export function isUnavailableError(e: unknown): e is Error & { status: 410; unavailableReason: UnavailableReason } {
  return !!(e as { unavailableReason?: string } | undefined)?.unavailableReason;
}

interface PythonError extends Error {
  status?: number;
  unavailableReason?: UnavailableReason;
  tooLarge?: boolean;
}

/** The video is over the host's length or size cap (lib/mediaLimits): a
 *  definite no for this video, never retried, never streamed live instead. */
export function isTooLargeError(e: unknown): e is Error & { status: 413; tooLarge: true } {
  return (e as { tooLarge?: boolean } | undefined)?.tooLarge === true;
}

/** The error a known-unavailable video fails with, without asking yt-dlp
 *  again (lib/sources/failureMemo). Same shape as the one spawnPython builds
 *  from yt-dlp's own answer, so every caller treats it the same. */
function knownUnavailableError(videoId: string): PythonError | null {
  const known = recentFailure(videoId);
  if (known?.kind !== 'unavailable') return null;
  const e: PythonError = new Error(known.message);
  e.status = 410;
  e.unavailableReason = known.reason;
  return e;
}

/** Remember a definite "this video is gone" so the next request for it
 *  (the player's retry, the real play after a prefetch) is answered at once. */
function noteFailure(videoId: string, e: unknown): void {
  if (isUnavailableError(e)) rememberUnavailable(videoId, e.unavailableReason, e.message);
}

function tooLargeError(message: string): PythonError {
  const e: PythonError = new Error(message);
  e.status = 413;
  e.tooLarge = true;
  return e;
}

// Prepend the venv's bin/ to PATH so yt-dlp can find ffmpeg: update.sh links
// the imageio-ffmpeg binary to .venv/bin/ffmpeg (player.py also hands it to
// yt-dlp as ffmpeg_location, via ffmpeg_path.py). Without ffmpeg, yt-dlp
// downloads fragmented DASH MP4s that <audio> elements refuse.
const VENV_BIN = path.dirname(PYTHON_BIN);
const SUBPROCESS_PATH = `${VENV_BIN}:${process.env.PATH ?? ''}`;

/** One readable line explaining why the helper failed.
 *
 *  yt-dlp's own "ERROR: ..." line is the useful part; everything around it is
 *  a traceback through site-packages. Falls back to a plain statement rather
 *  than dumping raw output. */
function pythonReason(stderr: string, code: number | null): string {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  const ytdlp = [...lines].reverse().find((l) => l.startsWith('ERROR:'));
  if (ytdlp) {
    const cleaned = ytdlp.replace(/^ERROR:\s*/, '').replace(/;\s*please report this issue.*$/i, '');
    return cleaned.slice(0, 200);
  }
  const exception = [...lines].reverse().find((l) => /^[A-Za-z_.]+(Error|Exception):/.test(l));
  if (exception) return exception.slice(0, 200);
  return `the media helper failed (exit ${code ?? '?'})`;
}

/** Python helpers allowed to run at once, per lane (bughunt S04). Search and
 *  every other public route could start one per request with no ceiling, so
 *  a flood of requests was a flood of processes on the host. Each lane has
 *  its own slots so slow work cannot starve quick work: a 3-minute download
 *  or an import's batch never holds the slot a search needs.
 *
 *  Downloads are the third lane, and that lane IS the global download gate
 *  (lib/downloadGate, `MAX_CONCURRENT_DOWNLOADS`, default 2): ensureDownloaded
 *  takes a gate slot and spawns yt-dlp directly, never through runPython, so
 *  a download is counted once and never also holds an interactive slot. The
 *  gate is also where the auto cache's prefetch asks for an idle slot
 *  (`tryAcquireIdle`), so a prefetch can never take a slot a listener is
 *  waiting for.
 *
 *  A job only holds a slot while its own process runs and never waits on
 *  another lane while holding one, so a download that falls back to a stream
 *  lookup (interactive) cannot deadlock: the download's gate slot is already
 *  released by then. Lining a tab up (lib/tabAlign.ts) spawns its own
 *  processes and stays outside: one job at a time (lib/pythonJobs.ts) and
 *  rate limited per member. */
export type PythonLane = 'interactive' | 'bulk';

function envCap(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** One set of lanes per server PROCESS, like inFlight below: every route
 *  that runs Python bundles its own copy of this module, and with the lanes
 *  on the module each copy ran its own PYTHON_MAX_CONCURRENCY processes. */
const LANES_KEY = Symbol.for('ember.pythonLanes');
const LANES = ((globalThis as Record<symbol, unknown>)[LANES_KEY] ??= {
  // Search, stream lookups, album/artist/track pages, lyrics, trending.
  interactive: createSemaphore(envCap('PYTHON_MAX_CONCURRENCY', 4), { queueTimeoutMs: 15_000, maxQueue: 64 }),
  // Import batches (match, classify, playlist reads): they retry on a 503.
  bulk: createSemaphore(envCap('PYTHON_MAX_BULK', 2), { queueTimeoutMs: 120_000, maxQueue: 64 }),
} satisfies Record<PythonLane, Semaphore>) as Record<PythonLane, Semaphore>;

/** How long a listener's cold download may wait for a gate slot, and how
 *  many may wait at once, before it fails with a 503 (the stream route then
 *  falls back to live streaming) instead of queueing forever. */
const DOWNLOAD_QUEUE_TIMEOUT_MS = 60_000;
const DOWNLOAD_MAX_WAITING = 64;

/** Commands that never go to a kept-running helper (see pythonPool): the
 *  trending chart paces its requests over up to a minute and is cached for
 *  hours, so it would hold a worker for nothing. Downloads and loudness do
 *  not come through runPython at all (they call spawnPython). */
const ONE_SHOT_COMMANDS = new Set(['trending']);

/** One `player.py` run, once its lane has a free slot. A job that waits too
 *  long fails with a 503 instead of queueing forever. Interactive work goes
 *  to a kept-running helper when one is free (pythonPool), else a one-shot
 *  process; bulk work (imports, charts) stays one-shot so it never holds the
 *  helpers a listener is waiting on. */
function runPython<T = unknown>(
  args: string[],
  {
    timeoutMs = 30000,
    lane = 'interactive',
    onLine,
  }: { timeoutMs?: number; lane?: PythonLane; onLine?: (value: unknown) => void } = {},
): Promise<T> {
  const pool = lane === 'interactive' && !ONE_SHOT_COMMANDS.has(args[0] ?? '') ? pythonPool() : null;
  const job = pool
    ? () => workerPython<T>(pool, args, timeoutMs, onLine).catch((e: unknown) => {
      if (e instanceof WorkerUnavailableError) return spawnPython<T>(args, timeoutMs, onLine);
      throw e;
    })
    : () => spawnPython<T>(args, timeoutMs, onLine);
  return LANES[lane].run(job).catch((e: unknown) => {
    if (e instanceof BusyError) serverLogger.error('python', 'helper queue full', { lane, command: args[0] });
    throw e;
  });
}

/** How many `player.py serve` helpers may run at once: PYTHON_WORKERS,
 *  default 1, never more than 2; 0 turns them off (every call one-shot). */
function workerCap(): number {
  const raw = process.env.PYTHON_WORKERS;
  if (raw === undefined || raw.trim() === '') return 1;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, 2) : 1;
}

/** One pool per server PROCESS, like the lanes above. */
const POOL_KEY = Symbol.for('ember.pythonPool');

/** How often the helpers' code is looked at again (see helperCodeVersion). */
const CODE_CHECK_MS = 5_000;

/** yt-dlp's version file in the venv, wherever its python version put it. */
function ytdlpVersionFile(): string | null {
  const venv = path.dirname(VENV_BIN);
  for (const lib of ['lib', 'Lib']) {
    let names: string[];
    try {
      names = fs.readdirSync(path.join(venv, lib));
    } catch {
      continue;
    }
    for (const name of names) {
      const file = path.join(venv, lib, name, 'site-packages', 'yt_dlp', 'version.py');
      if (fs.existsSync(file)) return file;
    }
    const flat = path.join(venv, lib, 'site-packages', 'yt_dlp', 'version.py');
    if (fs.existsSync(flat)) return flat;
  }
  return null;
}

/** What code a helper would run: player.py's modification time and the
 *  installed yt-dlp's version file. A helper started before either changed
 *  (an edit, update.sh, a yt-dlp upgrade for 403s) is replaced instead of
 *  running the old code until it retires. */
function helperCodeVersion(): string {
  let player = '?';
  try {
    player = String(fs.statSync(PLAYER_SCRIPT).mtimeMs);
  } catch {
    // unreadable: compared as '?'
  }
  let ytdlp = '?';
  try {
    const file = ytdlpVersionFile();
    if (file) ytdlp = fs.readFileSync(file, 'utf8');
  } catch {
    // unreadable: compared as '?'
  }
  return `${player}|${ytdlp}`;
}

interface PoolRecord {
  pool: PythonPool;
  version: string;
  checkedAt: number;
}

function pythonPool(): PythonPool | null {
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[POOL_KEY] as PoolRecord | undefined;
  if (existing) {
    // At most one look every few seconds, however busy the server is.
    if (Date.now() - existing.checkedAt >= CODE_CHECK_MS) {
      existing.checkedAt = Date.now();
      const version = helperCodeVersion();
      if (version !== existing.version) {
        serverLogger.info('python', 'player.py or yt-dlp changed; replacing the python helpers');
        existing.pool.refresh();
        existing.version = version;
      }
    }
    return existing.pool;
  }
  const maxWorkers = workerCap();
  if (maxWorkers === 0) return null;
  const pool = createPythonPool({
    start: () => spawn(PYTHON_BIN, [PLAYER_SCRIPT, 'serve'], {
      env: { ...process.env, MUSIC_DIR, PATH: SUBPROCESS_PATH },
    }),
    maxWorkers,
    onStderr: (text) => process.stderr.write(redactSecrets(text)),
    log: (message, detail) => serverLogger.warn('python', message, detail),
  });
  g[POOL_KEY] = { pool, version: helperCodeVersion(), checkedAt: Date.now() } satisfies PoolRecord;
  return pool;
}

/** Reads NDJSON lines for `onLine` (the streamed search): each line is
 *  parsed and handed over; the first one that is not JSON stops the rest
 *  and is kept for the error. */
function lineReader(onLine?: (value: unknown) => void) {
  let badLine: string | null = null;
  return {
    take(line: string) {
      if (!line.trim() || badLine !== null) return;
      try {
        onLine?.(JSON.parse(line));
      } catch {
        badLine = line;
      }
    },
    bad: () => badLine,
  };
}

/** The failure (and its log line) of a helper that ran and failed. Logged
 *  here, so both the one-shot and the worker path log the same way. */
function logPythonFailure(e: PythonError, args: string[], timeoutMs: number, stderr: string, logMessage?: string) {
  // A video YouTube has taken down (removed, private, geo, members only,
  // age-restricted, "This video is not available") is an answer, not a fault: the host
  // did its job, and nothing on it needs fixing. Logged below 'error' so
  // the daily digest counts real problems only; a 403, a timeout or a
  // crash stays an error.
  if (e.unavailableReason) {
    serverLogger.info('python', 'video unavailable on YouTube', { args, reason: e.unavailableReason, detail: e.message });
  } else {
    serverLogger.error('python', logMessage ?? e.message, { args, helper: args[0], timeoutMs, stderr: stderr.slice(-200) }, e);
  }
}

function timeoutError(): PythonError {
  const e: PythonError = new Error('python timed out');
  e.status = 504;
  return e;
}

/** The browser-facing message stays generic; the log line names the helper
 *  (search, info, download, ...) and its limit so the daily digest groups
 *  timeouts per helper instead of as one lump. */
function timeoutLogMessage(args: string[], timeoutMs: number): string {
  return `python timed out: ${args[0] ?? 'unknown'} helper after ${Math.round(timeoutMs / 1000)}s`;
}

/** A helper that exited non-zero. The MESSAGE reaches the browser (and
 *  toasts), so it must be a sentence, not a Python traceback, those leak
 *  absolute server paths and tell the listener nothing. The full stderr
 *  still goes to the server log. */
function exitError(stderr: string, code: number | null): PythonError {
  const why = pythonReason(stderr, code);
  if (isTooLargeMessage(why)) return tooLargeError(why);
  const e: PythonError = new Error(why);
  e.status = 502;
  const reason = classifyYtdlpFailure(e.message);
  if (reason) { e.status = 410; e.unavailableReason = reason; }
  return e;
}

/** Include the args that triggered this so the next "bad python output"
 *  log tells us which call actually failed (info vs. search vs. ...). */
function badOutputError(args: string[], stdout: string): PythonError {
  const e: PythonError = new Error(`bad python output for [${args.join(' ')}]: ${stdout.slice(0, 200)}`);
  e.status = 502;
  return e;
}

/** A finished run's stdout, read the way its caller asked: NDJSON lines
 *  (resolved with undefined) or one JSON document. */
function parseOutput<T>(args: string[], stdout: string, lines: ReturnType<typeof lineReader> | null): T {
  if (lines) {
    lines.take(stdout);
    const bad = lines.bad();
    if (bad === null) return undefined as T;
    throw badOutputError(args, bad);
  }
  try {
    return JSON.parse(stdout) as T;
  } catch {
    throw badOutputError(args, stdout);
  }
}

/** The same run as spawnPython, on a kept-running helper. Rejects with
 *  WorkerUnavailableError (logged as info only) when the caller should run
 *  it one-shot instead: no helper could take it, or the helper failed it
 *  (a non-zero exit, a crash, output that does not parse) before handing
 *  over any streamed line. A helper in a bad state (a stale session, an old
 *  yt-dlp) then never shows the listener an error a one-shot run would not;
 *  a real failure fails the one-shot run too, which reports it. A timeout
 *  is not retried: that would double the wait. */
async function workerPython<T>(pool: PythonPool, args: string[], timeoutMs: number, onLine?: (value: unknown) => void): Promise<T> {
  const lines = onLine ? lineReader(onLine) : null;
  let delivered = 0;
  const take = lines ? (line: string) => { delivered += 1; lines.take(line); } : undefined;
  const retryOneShot = (why: string, stderr = '') => {
    serverLogger.info('python', 'helper failed a request; running it one-shot', {
      helper: args[0], why, stderr: stderr.slice(-200),
    });
    return new WorkerUnavailableError(`helper failed: ${why}`);
  };
  let answer: WorkerAnswer;
  try {
    answer = await pool.run(args, timeoutMs, take);
  } catch (e) {
    if (e instanceof WorkerUnavailableError) throw e;
    if (e instanceof WorkerTimeoutError) {
      const err = timeoutError();
      logPythonFailure(err, args, timeoutMs, '', timeoutLogMessage(args, timeoutMs));
      throw err;
    }
    if (delivered === 0) throw retryOneShot('it stopped unexpectedly');
    const err: PythonError = new Error('the media helper stopped unexpectedly');
    err.status = 502;
    logPythonFailure(err, args, timeoutMs, '');
    throw err;
  }
  const stderr = redactSecrets(answer.stderr);
  if (answer.code !== 0) {
    if (delivered === 0) throw retryOneShot(`exit ${answer.code}`, stderr);
    const e = exitError(stderr, answer.code);
    logPythonFailure(e, args, timeoutMs, stderr);
    throw e;
  }
  try {
    return parseOutput<T>(args, answer.stdout, lines);
  } catch (e) {
    if (delivered === 0) throw retryOneShot('bad output', stderr);
    logPythonFailure(e as PythonError, args, timeoutMs, stderr);
    throw e;
  }
}

/** The child's stderr is redacted on its way to both the terminal and the
 *  server log, so a helper that ever echoed a credential could not put it
 *  there. */
/** With `onLine`, stdout is read as NDJSON: each complete line is parsed
 *  and handed over the moment it arrives (the streamed search), and the
 *  promise resolves with undefined once the helper exits cleanly. Without
 *  it, stdout is one JSON document parsed at the end. */
function spawnPython<T>(args: string[], timeoutMs: number, onLine?: (value: unknown) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON_BIN, [PLAYER_SCRIPT, ...args], {
      env: { ...process.env, MUSIC_DIR, PATH: SUBPROCESS_PATH },
    });
    let stdout = '';
    let stderr = '';
    const reject_ = (e: PythonError, logMessage?: string) => {
      logPythonFailure(e, args, timeoutMs, stderr, logMessage);
      reject(e);
    };
    // Once the timeout fires, `close` still arrives (SIGKILL doesn't skip it)
    // with some non-zero code, which would otherwise log AND reject a second
    // time for the same one timeout.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      reject_(timeoutError(), timeoutLogMessage(args, timeoutMs));
    }, timeoutMs);
    // NDJSON mode: only the unfinished tail of the last chunk is kept.
    const lines = onLine ? lineReader(onLine) : null;
    child.stdout.on('data', (d) => {
      stdout += d.toString();
      if (!lines) return;
      const parts = stdout.split('\n');
      stdout = parts.pop() ?? '';
      parts.forEach(lines.take);
    });
    // Buffer stderr for error reporting AND forward live to Node's stderr so
    // `[search] …` / yt-dlp logs surface in the dev/prod terminal as they
    // happen, not just when the process fails.
    child.stderr.on('data', (d) => {
      const text = redactSecrets(d.toString());
      stderr += text;
      process.stderr.write(text);
    });
    // The helper could not be started at all (the venv's python missing).
    // Node then also fires `close`, which must not log and reject again, and
    // its own message names the server's python path, not for the browser.
    let failedToStart = false;
    child.on('error', (e) => {
      clearTimeout(timer);
      if (timedOut || failedToStart) return;
      failedToStart = true;
      serverLogger.error('python', 'the media helper could not start', { args, command: PYTHON_BIN }, e);
      const err: PythonError = new Error('the media helper could not start');
      err.status = 502;
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut || failedToStart) return; // already rejected (and logged) above
      if (code !== 0) return reject_(exitError(stderr, code));
      try {
        resolve(parseOutput<T>(args, stdout, lines));
      } catch (e) {
        reject_(e as PythonError);
      }
    });
  });
}

interface RawYoutubeTrack {
  videoId: string;
  title: string;
  artist: string;
  artistId?: string | null;
  album?: string | null;
  albumId?: string | null;
  durationSec?: number;
  artworkUrl: string;
}

function normalize(t: RawYoutubeTrack): Track {
  return {
    id: `youtube:${t.videoId}`,
    sourceId: t.videoId,
    source: 'youtube',
    title: t.title,
    artist: t.artist,
    artistId: t.artistId ?? null,
    album: t.album ?? null,
    albumId: t.albumId ?? null,
    durationSec: t.durationSec ?? 0,
    artworkUrl: t.artworkUrl,
    streamUrl: `/api/youtube/stream/${t.videoId}`,
  };
}

function dedupeByVideoId(tracks: RawYoutubeTrack[]): RawYoutubeTrack[] {
  const seen = new Set<string>();
  return tracks.filter((t) => {
    if (!t.videoId || seen.has(t.videoId)) return false;
    seen.add(t.videoId);
    return true;
  });
}

const SEARCH_TTL_MS = 5 * 60 * 1000;
const SEARCH_CACHE_MAX = 100;

/** The same search typed with other capitals or spacing is the same search:
 *  one cache entry and one helper run for "Daft  Punk" and "daft punk". */
function searchKey(query: string, limit: number): string {
  return `${query.trim().replace(/\s+/g, ' ').toLowerCase()}:${limit}`;
}

/** An empty answer is cheap to ask again and, if search was having a bad
 *  moment, would otherwise read "no results" for the next 5 minutes. Asks
 *  for the same query that arrive while one is running share that run. */
const SEARCH_MEMO = createTtlMemo<Track[]>({ ttlMs: SEARCH_TTL_MS, max: SEARCH_CACHE_MAX, keep: (t) => t.length > 0 });

export function searchTracks(query: string, { limit = 30 } = {}): Promise<Track[]> {
  return SEARCH_MEMO.get(searchKey(query, limit), async () => {
    // `--` separates flags from positionals so a query string that starts with
    // `-` doesn't get misparsed as a flag by argparse. Flags come first.
    const results = await runPython<RawYoutubeTrack[]>(['search', '--limit', String(limit), '--', query]);
    return dedupeByVideoId(results).map(normalize);
  });
}

/** The four lookups of one streamed search, each a promise that settles
 *  the moment its line arrives from the helper, so the search route can
 *  send songs while videos are still on their way. */
export interface YoutubeSearchParts {
  songs: Promise<Track[]>;
  videos: Promise<Track[]>;
  artists: Promise<SearchArtist[]>;
  albums: Promise<SearchAlbum[]>;
}

type RawSearchLine =
  | { part: 'songs' | 'videos' | 'fallback'; tracks: RawYoutubeTrack[] }
  | { part: 'artists'; artists: SearchArtist[] }
  | { part: 'albums'; albums: SearchAlbum[] };

interface FinishedParts {
  songs: Track[];
  videos: Track[];
  artists: SearchArtist[];
  albums: SearchAlbum[];
}

/** An album line's entries, kept only when there is something to open. */
function readAlbums(value: unknown): SearchAlbum[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (a): a is SearchAlbum => !!a && typeof a.id === 'string' && !!a.id && typeof a.title === 'string' && !!a.title,
  );
}

/** Same bounds and rules as SEARCH_CACHE: 5 minutes, 100 queries, and an
 *  answer with no tracks is never kept. Its own map, since an entry here
 *  holds four lists rather than one. */
const PARTS_CACHE = new Map<string, { parts: FinishedParts; expires: number }>();
const PARTS_INFLIGHT = new Map<string, YoutubeSearchParts>();

function settled<T>(value: T): Promise<T> {
  return Promise.resolve(value);
}

/** One deferred part: resolve/reject from outside, and a rejection nobody
 *  has awaited yet never counts as unhandled. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  let done = false;
  const promise = new Promise<T>((res, rej) => {
    resolve = (v) => { done = true; res(v); };
    reject = (e) => { done = true; rej(e); };
  });
  promise.catch(() => {});
  return { promise, resolve, reject, isDone: () => done };
}

/** The streamed search (`player.py search --stream`): songs, videos,
 *  artists and albums asked in parallel in ONE helper run (one interactive lane slot,
 *  same limits and timeout as searchTracks), each part handed over as soon
 *  as it is ready. Videos that found nothing wait for the yt-dlp fallback,
 *  which only runs once songs and videos are both empty. A failed run
 *  rejects every part still waiting; parts already in stay as they were. */
export function searchTrackParts(query: string, { limit = 30 } = {}): YoutubeSearchParts {
  const key = searchKey(query, limit);
  const hit = PARTS_CACHE.get(key);
  if (hit && hit.expires > Date.now()) {
    return {
      songs: settled(hit.parts.songs),
      videos: settled(hit.parts.videos),
      artists: settled(hit.parts.artists),
      albums: settled(hit.parts.albums),
    };
  }
  // The same search already running: listen to its run instead of starting
  // a second helper (a promise can be awaited by any number of listeners).
  const running = PARTS_INFLIGHT.get(key);
  if (running) return running;

  const songs = deferred<Track[]>();
  const videos = deferred<Track[]>();
  const artists = deferred<SearchArtist[]>();
  const albums = deferred<SearchAlbum[]>();
  const got: FinishedParts = { songs: [], videos: [], artists: [], albums: [] };

  const onLine = (value: unknown) => {
    const line = value as RawSearchLine;
    if (line?.part === 'artists') {
      got.artists = Array.isArray(line.artists) ? line.artists : [];
      artists.resolve(got.artists);
      return;
    }
    if (line?.part === 'albums') {
      got.albums = readAlbums(line.albums);
      albums.resolve(got.albums);
      return;
    }
    if (line?.part !== 'songs' && line?.part !== 'videos' && line?.part !== 'fallback') return;
    const tracks = dedupeByVideoId(Array.isArray(line.tracks) ? line.tracks : []).map(normalize);
    if (line.part === 'songs') {
      got.songs = tracks;
      songs.resolve(tracks);
    } else if (tracks.length || line.part === 'fallback') {
      got.videos = tracks;
      videos.resolve(tracks);
    }
    // An empty videos line waits: the fallback may still fill it.
  };

  const handle: YoutubeSearchParts = {
    songs: songs.promise,
    videos: videos.promise,
    artists: artists.promise,
    albums: albums.promise,
  };
  PARTS_INFLIGHT.set(key, handle);

  runPython<void>(['search', '--stream', '--limit', String(limit), '--', query], { onLine }).then(
    () => {
      PARTS_INFLIGHT.delete(key);
      if (!songs.isDone()) songs.resolve([]);
      if (!videos.isDone()) videos.resolve([]);
      if (!artists.isDone()) artists.resolve([]);
      if (!albums.isDone()) albums.resolve([]);
      if (!got.songs.length && !got.videos.length) return;
      capInsert(PARTS_CACHE, key, { parts: got, expires: Date.now() + SEARCH_TTL_MS }, SEARCH_CACHE_MAX);
    },
    (e: unknown) => {
      PARTS_INFLIGHT.delete(key);
      for (const part of [songs, videos, artists, albums]) if (!part.isDone()) part.reject(e);
    },
  );

  return handle;
}

/** Downloads in flight, keyed by videoId.
 *
 *  Without this, every concurrent request for the same uncached track spawns
 *  its own yt-dlp. That is not rare: a player asking for a byte range opens
 *  several requests for one song, so a single play could kick off three or
 *  four downloads of the same file, all fighting for the same throttled
 *  YouTube budget and racing to write the same path. Callers share one run.
 *
 *  One list per server PROCESS, not per module copy: a production build
 *  bundles each route on its own (lib/sources/failureMemo), and the stream
 *  route must see a download the Save route or the auto cache started, or
 *  it serves the half-written file (isDownloading, below). */
const IN_FLIGHT_KEY = Symbol.for('ember.ytDownloadsInFlight');
const inFlight = ((globalThis as Record<symbol, unknown>)[IN_FLIGHT_KEY] ??= new Map()) as Map<string, Promise<string>>;

/** Is yt-dlp currently writing this track?
 *
 *  Matters because a download is NOT atomic: yt-dlp renames the file into
 *  place and then post-processes it, so `<id>.m4a` can exist while still being
 *  written. Serving it in that window hands the player a truncated file, the
 *  decoder starves and playback sits frozen at 0:00 with no error. */
export function isDownloading(videoId: string, quality: AudioQuality = 'default'): boolean {
  return inFlight.has(stemFor(videoId, quality));
}

/** Returns the path of a finished download, starting one when needed.
 *
 *  A cold download holds one slot of the global download gate
 *  (lib/downloadGate) for as long as yt-dlp runs; joining one already in
 *  flight never takes a slot. `prefetch` marks a low-priority caller (the
 *  auto cache fetching upcoming songs): it may start a cold download only
 *  when the host is idle, and gets a BusyError instead of waiting. */
export async function ensureDownloaded(
  videoId: string,
  opts: { prefetch?: boolean; quality?: AudioQuality } = {},
): Promise<string> {
  const quality = opts.quality ?? 'default';
  // In-flight downloads are keyed by the file stem: the two copies of a
  // song download independently.
  const key = stemFor(videoId, quality);
  if (!VIDEO_ID_RE.test(videoId)) {
    const e: PythonError = new Error('invalid videoId');
    e.status = 400;
    throw e;
  }

  // Order matters: join an in-flight download BEFORE trusting the disk. yt-dlp
  // renames the final filename into place and then post-processes it, so while
  // a download is running the file can exist and still be incomplete. Checking
  // the cache first handed callers those truncated bytes.
  const running = inFlight.get(key);
  if (running) return running;

  // Nothing running, a file on disk now is genuinely finished.
  const already = findCachedFile(videoId, quality);
  if (already) return already;

  // YouTube told us minutes ago that this video is gone: asking again only
  // spends seconds of yt-dlp (and a download slot) on the same answer.
  const gone = knownUnavailableError(videoId);
  if (gone) throw gone;

  let slot: Release | null = null;
  if (opts.prefetch) {
    slot = downloadGate.tryAcquireIdle();
    if (!slot) throw new BusyError(30);
  }

  const job = (async () => {
    // Registered in inFlight below before this first await, so a caller that
    // arrives while we wait for a slot joins this run instead of queueing.
    // The gate is the download lane: spawn directly, so the download is not
    // counted a second time against an interactive slot.
    let release: Release;
    try {
      release = slot ?? (await downloadGate.acquire({ timeoutMs: DOWNLOAD_QUEUE_TIMEOUT_MS, maxWaiting: DOWNLOAD_MAX_WAITING }));
    } catch (e) {
      if (e instanceof BusyError) serverLogger.error('python', 'download queue full', { videoId });
      throw e;
    }
    try {
      const args = quality === 'low' ? ['download', '--quality', 'low', '--', videoId] : ['download', '--', videoId];
      const result = await spawnPython<{ filePath: string }>(args, 180000);
      forgetFailure(videoId);
      forgetDownloadFailure(videoId);
      return result.filePath;
    } catch (e) {
      noteFailure(videoId, e);
      throw e;
    } finally {
      release();
    }
  })()
    .finally(() => {
      // Clear on failure too, so a transient error doesn't poison the track
      // until the process restarts.
      inFlight.delete(key);
    });

  inFlight.set(key, job);
  // A fresh download gets its loudness measured right away, in the
  // background, so its next play (usually the listener's real one, after a
  // prefetch) already has a gain. Never delays the file itself.
  // The gain is measured on the full copy and applies to both.
  if (quality === 'default') job.then(() => { void measureLoudness(videoId); }, () => {});
  return job;
}

/** Loudness normalization (loudness.py). A downloaded song is measured once
 *  with ffmpeg's ebur128 and its gain, in dB, lands beside it as
 *  `<videoId>.loudness.json`. The audio file is never changed: the player
 *  applies the gain as a volume multiplier. */
export function loudnessSidecarPath(videoId: string): string {
  return path.join(MUSIC_DIR, `${videoId}.loudness.json`);
}

/** The song's gain in dB, or null when it has not been measured.
 *
 *  Worked out from the stored measurement (lufs, peakDb) with today's policy
 *  (lib/loudnessPolicy), not read from the sidecar's gainDb: sidecars written
 *  under the first policy hold gains for a -14 LUFS target that turned nearly every
 *  song down 4 to 8 dB. A sidecar with no measurement in it counts as not
 *  measured (loudness.py measures it again). */
export function readTrackGain(videoId: string): number | null {
  if (!VIDEO_ID_RE.test(videoId)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(loudnessSidecarPath(videoId), 'utf8')) as { lufs?: unknown; peakDb?: unknown };
    // lufs is null for a silent file (loudness.py stores -inf as null).
    if (!raw || typeof raw !== 'object' || !(typeof raw.lufs === 'number' || raw.lufs === null)) return null;
    return gainForMeasurement(raw.lufs, raw.peakDb);
  } catch {
    return null;
  }
}

/** One measurement at a time: it is a full decode of the song, and nobody is
 *  waiting on it (a song without a gain just plays unchanged). Per server
 *  PROCESS, like inFlight: the loudness route and the routes that download
 *  each bundle their own copy of this module, and with module-level state
 *  they measured the same song twice at once, several songs in parallel. */
interface LoudnessState {
  lane: Semaphore;
  measuring: Map<string, Promise<number | null>>;
  /** A song ffmpeg could not read is not retried on every request. */
  measureFailedAt: Map<string, number>;
}
const LOUDNESS_KEY = Symbol.for('ember.loudnessMeasuring');
const loudnessState = ((globalThis as Record<symbol, unknown>)[LOUDNESS_KEY] ??= {
  lane: createSemaphore(1, { queueTimeoutMs: 300_000, maxQueue: 256 }),
  measuring: new Map(),
  measureFailedAt: new Map(),
} satisfies LoudnessState) as LoudnessState;
const { lane: LOUDNESS_LANE, measuring, measureFailedAt } = loudnessState;
const MEASURE_RETRY_MS = 10 * 60_000;

/** Measure a downloaded song's loudness (once; concurrent callers share the
 *  run) and resolve with its gain in dB. Null, without spawning anything,
 *  when the song is not fully on disk yet or failed to measure recently.
 *  Never rejects. */
export function measureLoudness(videoId: string): Promise<number | null> {
  const known = readTrackGain(videoId);
  if (known !== null) return Promise.resolve(known);
  const running = measuring.get(videoId);
  if (running) return running;
  if (isDownloading(videoId) || !findCachedFile(videoId)) return Promise.resolve(null);
  const failedAt = measureFailedAt.get(videoId);
  if (failedAt !== undefined && Date.now() - failedAt < MEASURE_RETRY_MS) return Promise.resolve(null);

  const job = LOUDNESS_LANE.run(() => spawnPython<{ gainDb?: unknown }>(['loudness', '--', videoId], 120_000))
    .then((r) => {
      measureFailedAt.delete(videoId);
      return typeof r?.gainDb === 'number' && Number.isFinite(r.gainDb) ? r.gainDb : null;
    })
    .catch((e: unknown) => {
      // A full queue is the host being busy, not the song being bad.
      if (!(e instanceof BusyError)) measureFailedAt.set(videoId, Date.now());
      return null;
    })
    .finally(() => measuring.delete(videoId));
  measuring.set(videoId, job);
  return job;
}

/** Resolve a single videoId to track metadata via ytmusicapi get_song.
 *  Returns null when the video doesn't exist / is private. Used by the
 *  shareable /track/<videoId> page for ids not yet in PocketBase. */
export async function getTrack(videoId: string): Promise<Track | null> {
  if (!VIDEO_ID_RE.test(videoId)) {
    const e: PythonError = new Error('invalid videoId');
    e.status = 400;
    throw e;
  }
  const raw = await runPython<RawYoutubeTrack & { error?: string }>(
    ['track', '--', videoId],
    { timeoutMs: 20000 },
  );
  if (!raw || raw.error || !raw.videoId) return null;
  return normalize(raw);
}

/** The YT Music artist channel id whose name matches `name` exactly (case and
 *  diacritics aside), or null. For tracks stored without an artistId. */
export async function findArtistId(name: string): Promise<string | null> {
  const raw = await runPython<{ id?: string | null }>(['artist-id', '--', name], { timeoutMs: 15000 });
  return raw?.id || null;
}

/** What `player.py trending` prints: the chart, blended across whichever
 *  countries it was asked for and could fetch, in rank order. */
export interface RawTrendingChart {
  title?: string | null;
  playlistId?: string | null;
  source?: string;
  /** Country codes that actually made it into the blend (player.py skips a
   *  country whose chart fetch failed rather than failing the whole call). */
  countries?: string[];
  tracks?: RawYoutubeTrack[];
}

/** One chart fetch through the player: `countries` is a comma list of chart
 *  country codes (a single code works too). Throws when every country's
 *  chart failed (player.py exits non-zero); lib/trending.ts caches the
 *  result. */
export async function fetchTrendingChart(countries: string): Promise<{ title: string | null; source: string; countries: string[]; tracks: Track[] }> {
  const raw = await runPython<RawTrendingChart | RawYoutubeTrack[]>(['trending', '--countries', countries], { timeoutMs: 60000 });
  return parseTrendingChart(raw);
}

/** Player output to Tracks. Order is the chart rank, so it is kept as is;
 *  duplicates keep their first (higher) position. Also accepts the old bare
 *  array output. */
export function parseTrendingChart(raw: RawTrendingChart | RawYoutubeTrack[] | null | undefined) {
  const chart: RawTrendingChart = Array.isArray(raw) ? { tracks: raw } : (raw ?? {});
  const tracks = dedupeByVideoId((chart.tracks ?? []).filter((t) => t && VIDEO_ID_RE.test(t.videoId ?? ''))).map(normalize);
  return { title: chart.title ?? null, source: chart.source ?? 'ytmusicapi', countries: chart.countries ?? [], tracks };
}

/** One chart of `player.py genre-charts`. */
export interface GenreChartFetch {
  slug: string;
  title: string;
  playlistId: string | null;
  tracks: Track[];
}

interface RawGenreCharts {
  charts?: { slug?: string; title?: string; playlistId?: string | null; tracks?: RawYoutubeTrack[] }[];
  failed?: string[];
}

/** Player output to charts: bad entries dropped, tracks deduped in rank
 *  order, a chart without a playable song left out. */
export function parseGenreCharts(raw: RawGenreCharts | null | undefined): { charts: GenreChartFetch[]; failed: string[] } {
  const charts: GenreChartFetch[] = [];
  for (const c of raw?.charts ?? []) {
    if (!c || typeof c.slug !== 'string' || !/^[a-z0-9-]{1,40}$/.test(c.slug)) continue;
    const tracks = dedupeByVideoId((c.tracks ?? []).filter((t) => t && VIDEO_ID_RE.test(t.videoId ?? ''))).map(normalize);
    if (tracks.length === 0) continue;
    charts.push({ slug: c.slug, title: String(c.title ?? c.slug), playlistId: c.playlistId ?? null, tracks });
  }
  const failed = Array.isArray(raw?.failed) ? raw.failed.filter((s): s is string => typeof s === 'string') : [];
  return { charts, failed };
}

/** Every genre chart plus the Balkan one, in one paced player run (about
 *  11 YouTube calls, 3 s apart), on the bulk lane. Throws when every chart
 *  failed; lib/charts.ts caches the result. */
export async function fetchGenreCharts(): Promise<{ charts: GenreChartFetch[]; failed: string[] }> {
  const raw = await runPython<RawGenreCharts>(['genre-charts'], { timeoutMs: 180_000, lane: 'bulk' });
  return parseGenreCharts(raw);
}

/** One album, single or EP in the new-releases answer. `kind` is lower case
 *  so the rest of the app never sees YouTube's spelling. */
export interface NewReleaseItem {
  browseId: string;
  title: string;
  kind: 'album' | 'ep' | 'single';
  /** YouTube gives a year and nothing finer, or nothing at all. */
  year: number | null;
  artworkUrl: string | null;
}

export interface NewReleasesArtist {
  id: string;
  name: string;
  releases: NewReleaseItem[];
}

/** An item of YouTube's "New albums & singles" shelf, which names its artist. */
export interface NewReleasesExploreItem extends NewReleaseItem {
  artist: string;
  artistId: string | null;
}

export interface NewReleasesFetch {
  artists: NewReleasesArtist[];
  /** null when the shelf was not asked for or its call failed ("explore" is then in `failed`). */
  explore: NewReleasesExploreItem[] | null;
  failed: string[];
}

interface RawRelease {
  browseId?: unknown;
  title?: unknown;
  year?: unknown;
  type?: unknown;
  artworkUrl?: unknown;
  artist?: unknown;
  artistId?: unknown;
}

interface RawNewReleases {
  artists?: { id?: unknown; name?: unknown; releases?: RawRelease[] | null }[] | null;
  explore?: RawRelease[] | null;
  failed?: unknown;
}

// Same alphabet as a liked artist's channel id (lib/newReleases/rules.ts).
const NEW_RELEASES_ARTIST_ID_RE = /^[A-Za-z0-9_-]{8,40}$/;
const RELEASE_BROWSE_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;

function releaseKind(type: unknown, otherwise: NewReleaseItem['kind']): NewReleaseItem['kind'] {
  const t = typeof type === 'string' ? type.trim().toLowerCase() : '';
  return t === 'album' || t === 'ep' || t === 'single' ? t : otherwise;
}

function releaseYear(year: unknown): number | null {
  const n = typeof year === 'number' ? year : typeof year === 'string' && /^\d{4}$/.test(year.trim()) ? Number(year.trim()) : NaN;
  return Number.isInteger(n) && n >= 1900 && n <= 2200 ? n : null;
}

function parseRelease(r: RawRelease | null | undefined, otherwise: NewReleaseItem['kind']): NewReleaseItem | null {
  if (!r || typeof r.browseId !== 'string' || !RELEASE_BROWSE_ID_RE.test(r.browseId)) return null;
  const title = typeof r.title === 'string' ? r.title.trim() : '';
  if (!title) return null;
  return {
    browseId: r.browseId,
    title,
    kind: releaseKind(r.type, otherwise),
    year: releaseYear(r.year),
    artworkUrl: typeof r.artworkUrl === 'string' && r.artworkUrl ? r.artworkUrl : null,
  };
}

/** Player output to releases: bad artist ids and bad browseIds dropped,
 *  duplicates dropped (first wins), kind normalised. A type that is none of
 *  the three falls back to the shelf it came from: an artist's page only
 *  names a type on singles, so an unknown one is a single there, and the
 *  explore shelf is "albums & singles", so an unknown one is an album. */
export function parseNewReleases(raw: RawNewReleases | null | undefined): NewReleasesFetch {
  const artists: NewReleasesArtist[] = [];
  const seenArtists = new Set<string>();
  for (const a of raw?.artists ?? []) {
    if (!a || typeof a.id !== 'string' || !NEW_RELEASES_ARTIST_ID_RE.test(a.id) || seenArtists.has(a.id)) continue;
    seenArtists.add(a.id);
    const seen = new Set<string>();
    const releases: NewReleaseItem[] = [];
    for (const r of a.releases ?? []) {
      const item = parseRelease(r, 'single');
      if (!item || seen.has(item.browseId)) continue;
      seen.add(item.browseId);
      releases.push(item);
    }
    artists.push({ id: a.id, name: typeof a.name === 'string' ? a.name : '', releases });
  }

  let explore: NewReleasesExploreItem[] | null = null;
  if (Array.isArray(raw?.explore)) {
    explore = [];
    const seen = new Set<string>();
    for (const r of raw.explore) {
      const item = parseRelease(r, 'album');
      if (!item || seen.has(item.browseId)) continue;
      seen.add(item.browseId);
      const artistId = typeof r.artistId === 'string' && NEW_RELEASES_ARTIST_ID_RE.test(r.artistId) ? r.artistId : null;
      explore.push({ ...item, artist: typeof r.artist === 'string' ? r.artist : '', artistId });
    }
  }
  const failed = Array.isArray(raw?.failed) ? raw.failed.filter((s): s is string => typeof s === 'string') : [];
  return { artists, explore, failed };
}

/** The newest releases of several artists, plus YouTube's own new-releases
 *  shelf when `explore`, in one paced player run on the bulk lane (one live
 *  call per artist and one for the shelf, 3 s apart). Invalid ids are never
 *  sent; with nothing to ask it answers without spawning. Throws when
 *  nothing at all came back. */
export async function fetchNewReleases(artistIds: string[], { explore = false }: { explore?: boolean } = {}): Promise<NewReleasesFetch> {
  const valid = [...new Set(artistIds.filter((id) => NEW_RELEASES_ARTIST_ID_RE.test(id)))];
  if (valid.length === 0 && !explore) return { artists: [], explore: null, failed: [] };
  const calls = valid.length + (explore ? 1 : 0);
  // `--artists=<list>` so a hyphen-leading channel id is not read as an option.
  const args = ['new-releases'];
  if (valid.length > 0) args.push(`--artists=${valid.join(',')}`);
  if (explore) args.push('--explore');
  const raw = await runPython<RawNewReleases>(args, { timeoutMs: 30_000 + calls * 15_000, lane: 'bulk' });
  return parseNewReleases(raw);
}

/** The radio of several seeds in one paced player run, on the bulk lane:
 *  `{ radios: [{ seed, tracks }], failed }`. Invalid seeds are never sent.
 *  Throws when every seed failed. */
export async function fetchRadioBatch(seeds: string[], limit = 30): Promise<{ radios: { seed: string; tracks: Track[] }[]; failed: string[] }> {
  const valid = [...new Set(seeds.filter((s) => VIDEO_ID_RE.test(s)))];
  if (valid.length === 0) return { radios: [], failed: [] };
  // `--seeds=<list>` so a hyphen-leading id is not read as an option.
  const raw = await runPython<{ radios?: { seed?: string; tracks?: RawYoutubeTrack[] }[]; failed?: string[] }>(
    ['radio-batch', `--seeds=${valid.join(',')}`, '--limit', String(limit)],
    { timeoutMs: 30_000 + valid.length * 15_000, lane: 'bulk' },
  );
  const radios = (raw?.radios ?? [])
    .filter((r) => r && typeof r.seed === 'string')
    .map((r) => ({
      seed: r.seed as string,
      tracks: dedupeByVideoId((r.tracks ?? []).filter((t) => t && VIDEO_ID_RE.test(t.videoId ?? ''))).map(normalize),
    }));
  return { radios, failed: Array.isArray(raw?.failed) ? raw.failed.filter((s): s is string => typeof s === 'string') : [] };
}

interface RecommendedArgs {
  seed?: string;
  country?: string;
  limit?: number;
}

/** Radio for one seed song changes slowly, and the same seed is asked for by
 *  Home's rows, the player's radio and the pickers at about the same time.
 *  Ten minutes per seed, country and size; a failure or an empty list is not
 *  kept, and concurrent asks share one helper run. */
const RECOMMENDED_MEMO = createTtlMemo<Track[]>({ ttlMs: 10 * 60 * 1000, max: 200, keep: (t) => t.length > 0 });

export function getRecommended({ seed, country = 'ZZ', limit = 30 }: RecommendedArgs = {}): Promise<Track[]> {
  const key = `${seed && VIDEO_ID_RE.test(seed) ? seed : ''}|${country}|${limit}`;
  return RECOMMENDED_MEMO.get(key, () => fetchRecommended({ seed, country, limit }));
}

async function fetchRecommended({ seed, country = 'ZZ', limit = 30 }: RecommendedArgs): Promise<Track[]> {
  const args = ['recommended', '--country', country, '--limit', String(limit)];
  // `--seed=<id>` (not `--seed <id>`) so a hyphen-leading videoId (legal per
  // VIDEO_ID_RE, e.g. "-UaaeSP971U") is never mistaken by argparse for
  // another option. `--` can't help here since --seed is an optional, not
  // a positional.
  if (seed && VIDEO_ID_RE.test(seed)) args.push(`--seed=${seed}`);
  const results = await runPython<RawYoutubeTrack[]>(args);
  return dedupeByVideoId(results).map(normalize);
}

interface RawArtist {
  name?: string;
  description?: string | null;
  thumbnails?: { url: string }[];
  tracks?: RawYoutubeTrack[];
  albums?: unknown[];
  singles?: unknown[];
  error?: string;
  reason?: 'not-found' | 'failed';
}

interface RawAlbumDetail {
  title?: string;
  artist?: string;
  artistId?: string | null;
  year?: number | null;
  thumbnails?: { url: string; width?: number; height?: number }[];
  trackCount?: number;
  totalDurationSec?: number;
  tracks?: RawYoutubeTrack[];
  error?: string;
  reason?: 'not-found' | 'failed';
}

/** The helper's `{error, reason}` for an album or artist lookup, as an error
 *  fit for the browser. Only the helper's own short message is passed on:
 *  an older helper put ytmusicapi's whole response dump in `error`. */
function browseError(kind: 'album' | 'artist', result: { error?: string; reason?: string }): PythonError {
  const notFound = result.reason === 'not-found';
  const fallback = notFound
    ? `${kind === 'album' ? 'Album' : 'Artist'} not found`
    : `Couldn't load this ${kind} from YouTube Music right now`;
  const short = result.reason && result.error && result.error.length <= 120;
  const e: PythonError = new Error(short ? result.error : fallback);
  e.status = notFound ? 404 : 502;
  return e;
}

const ALBUM_ID_RE = /^[A-Za-z0-9_-]{8,40}$/;

export async function getAlbum(browseId: string) {
  if (!ALBUM_ID_RE.test(browseId)) {
    const e: PythonError = new Error('invalid albumId');
    e.status = 400;
    throw e;
  }
  const result = await runPython<RawAlbumDetail>(['album', '--', browseId], { timeoutMs: 30000 });
  if (result?.error) throw browseError('album', result);
  return {
    title: result?.title ?? 'Album',
    artist: result?.artist ?? 'Unknown',
    artistId: result?.artistId ?? null,
    year: result?.year ?? null,
    thumbnails: result?.thumbnails ?? [],
    trackCount: result?.trackCount ?? 0,
    totalDurationSec: result?.totalDurationSec ?? 0,
    tracks: (result?.tracks ?? []).filter((t) => t.videoId).map(normalize),
  };
}

const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{10,60}$/;

interface RawYtPlaylist {
  title?: string;
  tracks?: RawYoutubeTrack[];
  error?: string;
  reason?: 'private' | 'not-found' | 'failed';
}

const YT_PLAYLIST_ERRORS: Record<NonNullable<RawYtPlaylist['reason']>, [string, number]> = {
  private: ['That playlist is private. Set it to public or unlisted on YouTube Music, then try again.', 403],
  'not-found': ["Couldn't find that playlist. Check the link and try again.", 404],
  failed: ["Couldn't read that playlist from YouTube Music right now. Try again in a moment.", 502],
};

/** Public YT Music (or YouTube) playlist -> name + normalized tracks.
 *  player.py reads it with ytmusicapi and falls back to yt-dlp. */
export async function getYtPlaylist(playlistId: string): Promise<{ name: string; tracks: Track[] }> {
  if (!PLAYLIST_ID_RE.test(playlistId)) {
    const e: PythonError = new Error("That doesn't look like a playlist link.");
    e.status = 400;
    throw e;
  }
  const result = await runPython<RawYtPlaylist>(['ytplaylist', '--', playlistId], { timeoutMs: 90000, lane: 'bulk' });
  if (result?.error) {
    const [message, status] = YT_PLAYLIST_ERRORS[result.reason ?? 'failed'] ?? YT_PLAYLIST_ERRORS.failed;
    const e: PythonError = new Error(message);
    e.status = status;
    throw e;
  }
  return {
    name: result?.title ?? 'Imported playlist',
    tracks: dedupeByVideoId(result?.tracks ?? []).map(normalize),
  };
}

/** A raw search hit from `player.py match`: the track plus what the scorer
 *  reads. Unscored; lib/import/match.ts scores it. */
export interface RawMatchCandidate {
  track: Track;
  artists: string[];
  videoType: string | null;
  explicit: boolean | null;
}

interface RawCandidateJson extends RawYoutubeTrack {
  artists?: string[];
  videoType?: string | null;
  isExplicit?: boolean | null;
}

interface RawMatchResult {
  results?: (RawCandidateJson[] | null)[];
  /** Indexes whose search raised: "could not ask", not "nothing found". */
  failed?: number[];
}

/** Up to 5 YT Music candidates per {title, artist} item (8 or fewer items per
 *  call), in input order. `titleOnly` searches the title alone with
 *  ignore_spelling, the second try for items the first search missed. Import
 *  batches use the bulk lane; a listener waiting on the answer passes
 *  'interactive'. */
export async function searchMatchCandidates(
  items: { title: string; artist: string }[],
  { titleOnly = false, lane = 'bulk' }: { titleOnly?: boolean; lane?: PythonLane } = {},
): Promise<RawMatchCandidate[][]> {
  if (!items.length) return [];
  const queries = items.map((i) => `${i.title}\t${i.artist}`);
  const args = ['match', ...(titleOnly ? ['--title-only'] : []), '--', ...queries];
  const result = await runPython<RawMatchResult>(args, { timeoutMs: 60000, lane });
  if (result?.failed?.length) {
    // Usually YouTube Music's 503 for searching too fast. The import runner
    // backs off and repeats the batch rather than calling these not found.
    const e: PythonError = new Error('YouTube Music search failed, try again shortly');
    e.status = 503;
    throw e;
  }
  const rows = result?.results ?? [];
  return items.map((_, i) =>
    (rows[i] ?? [])
      .filter((r) => r && r.videoId)
      .map((r) => ({
        track: normalize(r),
        // "Unknown" is to_track_json's placeholder, not an artist: leave it
        // out so the scorer sees no artist data rather than a different one.
        artists: r.artists?.length ? r.artists : [r.artist].filter((a) => a && a !== 'Unknown'),
        videoType: r.videoType ?? null,
        explicit: typeof r.isExplicit === 'boolean' ? r.isExplicit : null,
      })),
  );
}

/** YouTube Music's own type for each liked video (8 or fewer per call, from
 *  the import runner): ATV, OMV, UGC or null. Throws when YouTube Music asks
 *  to slow down, so the runner backs off; one video failing is only listed
 *  in `failed`. */
export async function classifyVideos(videoIds: string[]): Promise<MusicCheck> {
  if (!videoIds.length) return { types: new Map(), failed: [] };
  const raw = await runPython<RawMusicCheck>(['classify', '--', ...videoIds], { timeoutMs: 60000, lane: 'bulk' });
  return parseMusicCheck(raw, videoIds);
}

export async function getArtist(channelId: string) {
  if (!/^[A-Za-z0-9_-]{8,40}$/.test(channelId)) {
    const e: PythonError = new Error('invalid artistId');
    e.status = 400;
    throw e;
  }
  const result = await runPython<RawArtist>(['artist', '--', channelId], { timeoutMs: 30000 });
  if (result?.error) throw browseError('artist', result);
  return {
    name: result?.name ?? 'Artist',
    description: result?.description ?? null,
    thumbnails: result?.thumbnails ?? [],
    tracks: (result?.tracks ?? []).filter((t) => t.videoId).map(normalize),
    albums: result?.albums ?? [],
    singles: result?.singles ?? [],
  };
}

interface StreamInfo {
  url: string;
  ext?: string;
  /** Headers yt-dlp used to resolve the format URL (notably User-Agent). The
   *  proxy must replay these when fetching googlevideo or it gets a 403. */
  httpHeaders?: Record<string, string>;
  durationSec?: number | null;
  filesize?: number | null;
  isLive?: boolean | null;
}

const URL_CACHE = new Map<string, { info: StreamInfo; expires: number }>();
// Fallback TTL when the upstream URL carries no readable expiry. googlevideo
// URLs are signed for ~6h, so an hour is still conservative.
const URL_TTL_MS = 60 * 60 * 1000;
// Same shape as SEARCH_CACHE above: drop the oldest insertion at the cap
// (not strict LRU, but TTL evicts stale entries anyway).
const URL_CACHE_MAX = 500;

/** Cache lifetime for a resolved stream URL. googlevideo URLs embed their own
 *  signed expiry (`expire=<unix seconds>`); trust it minus a 10-min margin.
 *  The old flat 5-min TTL made every timestamp-slider seek PAST the 5-minute
 *  mark re-spawn yt-dlp (seconds of lag), i.e. long tracks always lagged. */
function urlCacheExpiry(url: string): number {
  try {
    const expire = Number(new URL(url).searchParams.get('expire'));
    if (Number.isFinite(expire) && expire > 0) {
      const ms = expire * 1000 - 10 * 60 * 1000;
      if (ms > Date.now()) return Math.min(ms, Date.now() + 6 * 60 * 60 * 1000);
    }
  } catch {
    // unparseable URL, fall through to the flat TTL
  }
  return Date.now() + URL_TTL_MS;
}

interface RawGeniusCandidate {
  title?: string;
  artist?: string;
  url: string;
}

interface RawLyrics {
  lyrics?: string | null;
  source?: 'genius' | 'none';
  url?: string;
  error?: string;
}

export interface LyricsLine {
  /** Seconds from the start of the track. */
  time: number;
  text: string;
}

export interface LyricsResult {
  lyrics: string | null;
  source: 'genius' | 'lrclib' | 'none';
  url: string | null;
  /** Time-synced lines when the source provides them. Empty/undefined
   *  means we only have plain text, the UI renders it as a single block. */
  synced?: LyricsLine[];
}

const LYRICS_CACHE = new Map<string, { result: LyricsResult; expires: number }>();
const LYRICS_TTL_MS = 6 * 60 * 60 * 1000;
/** Lyrics lookups running now, by cache key, so two askers share one. */
const LYRICS_INFLIGHT = new Map<string, Promise<LyricsResult>>();
const LYRICS_CACHE_MAX = 500;
/** Behind the memo: the answers on disk, so a restart does not look every
 *  song up again (lib/lyricsDiskCache). Null when there is no dir for it. */
let lyricsDisk: LyricsDiskCache<LyricsResult> | null | undefined;
function lyricsDiskCache(): LyricsDiskCache<LyricsResult> | null {
  if (lyricsDisk === undefined) {
    const dir = defaultLyricsCacheDir();
    lyricsDisk = dir ? createLyricsDiskCache<LyricsResult>({ dir }) : null;
  }
  return lyricsDisk;
}

/** Remember one answer in memory and on disk. */
function rememberLyrics(cacheKey: string, result: LyricsResult): void {
  capInsert(LYRICS_CACHE, cacheKey, { result, expires: Date.now() + LYRICS_TTL_MS }, LYRICS_CACHE_MAX);
  void lyricsDiskCache()?.set(cacheKey, result).catch(() => {});
}

/** Shared with URL_CACHE: both are keyed by an unbounded input (every
 *  videoId or title+artist ever played), so without a cap they grow for the
 *  life of the process. Same eviction as SEARCH_CACHE above. */
function capInsert<V>(map: Map<string, V>, key: string, value: V, max: number): void {
  if (map.size >= max && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/** Parse LRC body into sorted {time, text} entries. Tolerates the common
 *  `[mm:ss.xx]` and `[mm:ss]` forms, multiple stamps per line, and metadata
 *  tags like `[ar:...]`/`[ti:...]` which we silently skip. */
function parseLRC(body: string): LyricsLine[] {
  const stampRe = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  const lines: LyricsLine[] = [];
  for (const raw of body.split('\n')) {
    const stamps: number[] = [];
    let lastEnd = 0;
    let m: RegExpExecArray | null;
    stampRe.lastIndex = 0;
    while ((m = stampRe.exec(raw)) !== null) {
      const mm = Number(m[1]);
      const ss = Number(m[2]);
      const frac = m[3] ? Number(m[3]) / 10 ** m[3].length : 0;
      stamps.push(mm * 60 + ss + frac);
      lastEnd = stampRe.lastIndex;
    }
    if (stamps.length === 0) continue;
    const text = raw.slice(lastEnd).trim();
    for (const t of stamps) lines.push({ time: t, text });
  }
  lines.sort((a, b) => a.time - b.time);
  return lines;
}

interface RawLrclibHit {
  id?: number;
  trackName?: string;
  artistName?: string;
  /** Seconds, the length of the version these lyrics were timed to. */
  duration?: number;
  plainLyrics?: string | null;
  syncedLyrics?: string | null;
  instrumental?: boolean;
}

/** YouTube titles arrive with cruft like "(Official Music Video)" or
 *  "feat. X" that LRCLib's matcher trips over. Strip the noise so a track
 *  like "Until the World Goes Cold (Official Music Video)" looks up as
 *  just "Until the World Goes Cold". */
function cleanForLyricsLookup(s: string): string {
  return s
    .replace(/\s*[\[(][^\])]*\b(official|lyric|lyrics|music|audio|video|hd|hq|4k|live|remaster(ed)?|visualizer|mv|m\/v)\b[^\])]*[\])]/gi, '')
    .replace(/\s*[-–\u2014]\s*(official|lyric|lyrics|music|audio|video|hd|hq|4k|live|remaster(ed)?)\b.*$/i, '')
    .replace(/\s*[\[(]?\bfeat(?:uring)?\.?\b[^)\]]*[\])]?/gi, '')
    .replace(/\s*[\[(]?\bft\.\b[^)\]]*[\])]?/gi, '')
    .replace(/\s+VEVO\b/gi, '')
    .replace(/\s+-\s+Topic\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** LRCLib is a community database that returns both `syncedLyrics` (LRC
 *  format) and `plainLyrics` for a track. No auth, no rate limits to speak
 *  of. We try it first because it's the only source we have with timing
 *  info, falling back to Genius (via the Python scraper) only when LRCLib
 *  has nothing.
 *
 *  Uses /api/search (fuzzy) rather than /api/get (exact) because YouTube
 *  metadata almost never matches LRCLib's clean artist/title strings. The
 *  search returns every version of a song (radio edit, live, extended), so
 *  with the track's length known, synced lines only come from a version
 *  within LRCLIB_DURATION_SLACK_SEC of it; other versions give words only.
 *
 *  `failed` means LRCLib itself could not answer (timeout, network, a bad
 *  response), as opposed to answering "nothing", so the caller can skip
 *  caching whatever it falls back to. */
const LRCLIB_DURATION_SLACK_SEC = 3;

async function fetchLrclib(
  title: string,
  artist: string,
  durationSec?: number,
): Promise<{ result: LyricsResult | null; failed: boolean }> {
  const none = { result: null, failed: false };
  const failed = { result: null, failed: true };
  const cleanTitle = cleanForLyricsLookup(title);
  const cleanArtist = cleanForLyricsLookup(artist);
  const params = new URLSearchParams({ track_name: cleanTitle });
  if (cleanArtist) params.set('artist_name', cleanArtist);
  const url = `https://lrclib.net/api/search?${params.toString()}`;
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': 'Ember (+https://github.com/ParalelSt/ember)' },
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return failed;
  }
  if (!res.ok) return failed;
  let hits = (await res.json().catch(() => null)) as RawLrclibHit[] | null;
  if (!Array.isArray(hits)) return failed;
  if (hits.length === 0) return none;

  // LRCLib's fuzzy search returns neighbours too: keep only hits that are
  // this song (title, artist, length), best first. None passing means
  // "no lyrics here", not the closest wrong song.
  const want = { title: cleanTitle, artist: cleanArtist, durationSec };
  const scored = hits
    .map((h) => ({ h, score: scoreLyricsCandidate(want, { title: h.trackName, artist: h.artistName, durationSec: h.duration }) }))
    .filter((x) => x.score >= LYRICS_MATCH_THRESHOLD)
    .sort((a, b) => b.score - a.score);
  hits = scored.map((x) => x.h);
  if (hits.length === 0) return none;

  const hasSynced = (h: RawLrclibHit) => !h.instrumental && !!h.syncedLyrics && h.syncedLyrics.trim().length > 0;
  const hasPlain = (h: RawLrclibHit) => !h.instrumental && !!h.plainLyrics;
  const known = typeof durationSec === 'number' && durationSec > 0;
  const off = (h: RawLrclibHit) =>
    typeof h.duration === 'number' ? Math.abs(h.duration - (durationSec as number)) : Infinity;
  // Prefer a hit that actually has synced lyrics, that's the whole point
  // of going to LRCLib, from the closest version when the length is known.
  const timed = known
    ? hits.filter((h) => hasSynced(h) && off(h) <= LRCLIB_DURATION_SLACK_SEC).sort((a, b) => off(a) - off(b))[0]
    : hits.find(hasSynced);
  const hit = timed ?? hits.find(hasPlain) ?? (known ? hits.find(hasSynced) : undefined);
  if (!hit) return none;

  // Another version's timing would run ahead of or behind the song.
  const synced = hit === timed && hit.syncedLyrics ? parseLRC(hit.syncedLyrics) : [];
  const plain = (hit.plainLyrics ?? '').trim()
    || (hit.syncedLyrics ? parseLRC(hit.syncedLyrics).map((l) => l.text).join('\n') : '');
  if (!plain && synced.length === 0) return none;
  return {
    result: {
      lyrics: plain || null,
      source: 'lrclib',
      url: null,
      synced: synced.length ? synced : undefined,
    },
    failed: false,
  };
}

export async function getLyrics(
  title: string,
  artist: string,
  durationSec?: number,
  /** `beforeHelper` runs right before the Genius helper (a Python process,
   *  up to 20 s) would start, and never for a cached or LRCLib answer: a
   *  rate limit throws from it to refuse only the costly lookups. */
  opts: { beforeHelper?: () => void } = {},
): Promise<LyricsResult> {
  const cleanTitle = title.trim().slice(0, 200);
  const cleanArtist = artist.trim().slice(0, 200);
  if (!cleanTitle) {
    const e: PythonError = new Error('missing title');
    e.status = 400;
    throw e;
  }
  // v2 = LRCLib (synced) path added. v3 = candidates are checked against
  // the song (title, artist, length); bumping drops cached answers that may
  // be another song's words. The length is part of the key: two versions of
  // a song time differently.
  const seconds = Number.isFinite(durationSec) && (durationSec as number) > 0 ? Math.round(durationSec as number) : 0;
  const cacheKey = `v3:${cleanArtist}::${cleanTitle}::${seconds}`.toLowerCase();
  const cached = LYRICS_CACHE.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.result;

  // Someone is already looking this song up: wait for that answer. If that
  // lookup fails (it may have been refused by ITS caller's rate limit), this
  // caller runs its own, so one person's failure is never another's answer.
  const running = LYRICS_INFLIGHT.get(cacheKey);
  if (running) {
    try {
      return await running;
    } catch {
      // fall through to a lookup of our own
    }
  }
  const lookup = lookupLyrics(cacheKey, cleanTitle, cleanArtist, seconds, opts);
  if (!running) {
    LYRICS_INFLIGHT.set(cacheKey, lookup);
    const forget = () => {
      if (LYRICS_INFLIGHT.get(cacheKey) === lookup) LYRICS_INFLIGHT.delete(cacheKey);
    };
    lookup.then(forget, forget);
  }
  return lookup;
}

async function lookupLyrics(
  cacheKey: string,
  cleanTitle: string,
  cleanArtist: string,
  seconds: number,
  opts: { beforeHelper?: () => void },
): Promise<LyricsResult> {
  const disk = lyricsDiskCache();
  const saved = disk ? await disk.get(cacheKey).catch(() => null) : null;
  if (saved) {
    capInsert(LYRICS_CACHE, cacheKey, { result: saved, expires: Date.now() + LYRICS_TTL_MS }, LYRICS_CACHE_MAX);
    return saved;
  }

  // Prefer LRCLib because it can give us synced timing. If it has nothing
  // useful, fall back to Genius via the Python scraper for the plain text.
  const lrclib = await fetchLrclib(cleanTitle, cleanArtist, seconds || undefined);
  const fromLrclib = lrclib.result;
  if (fromLrclib) {
    rememberLyrics(cacheKey, fromLrclib);
    return fromLrclib;
  }

  opts.beforeHelper?.();
  // Genius: list the hits, take the one that is this song, then read its
  // page. No hit passing is an honest "none".
  const found = await runPython<{ candidates?: RawGeniusCandidate[]; error?: string }>(
    ['lyrics', '--candidates', '--', cleanTitle, cleanArtist],
    { timeoutMs: 20000 },
  );
  if (found?.error) {
    const e: PythonError = new Error(found.error);
    e.status = 502;
    throw e;
  }
  const pick = pickBestLyricsCandidate(
    { title: cleanTitle, artist: cleanArtist },
    found?.candidates ?? [],
    (c) => ({ title: c.title, artist: c.artist }),
  );
  const raw = pick
    ? await runPython<RawLyrics>(['lyrics', '--url', pick.url, '--', cleanTitle, cleanArtist], { timeoutMs: 20000 })
    : null;
  if (raw?.error) {
    const e: PythonError = new Error(raw.error);
    e.status = 502;
    throw e;
  }
  const result: LyricsResult = {
    lyrics: raw?.lyrics ?? null,
    source: raw?.source ?? 'none',
    url: raw?.url ?? null,
  };
  // LRCLib failing is not LRCLib having nothing: an hour of plain (or no)
  // lyrics because of one timeout is the wrong trade, so ask it again.
  if (!lrclib.failed) rememberLyrics(cacheKey, result);
  return result;
}

/** Drop a cached stream URL so the next resolve re-extracts. Used when the
 *  upstream 403s: the signed URL may have gone stale inside its own expiry. */
export function invalidateStreamUrl(videoId: string): void {
  URL_CACHE.delete(videoId);
}

/** Would the next resolveStreamUrl answer from the cache?
 *
 *  The stream route asks before it fetches: a 403 on a REPLAYED url can mean
 *  the signature went stale and is worth one re-extraction, while a 403 on a
 *  url yt-dlp produced moments ago means YouTube is refusing us, and running
 *  yt-dlp again to hear that twice only makes the listener wait. */
export function hasCachedStreamUrl(videoId: string): boolean {
  const cached = URL_CACHE.get(videoId);
  return !!cached && cached.expires > Date.now();
}

export async function resolveStreamUrl(videoId: string): Promise<StreamInfo> {
  if (!VIDEO_ID_RE.test(videoId)) {
    const e: PythonError = new Error('invalid videoId');
    e.status = 400;
    throw e;
  }
  const cached = URL_CACHE.get(videoId);
  if (cached && cached.expires > Date.now()) return cached.info;
  const gone = knownUnavailableError(videoId);
  if (gone) throw gone;
  let info: StreamInfo;
  try {
    info = await runPython<StreamInfo>(['info', '--', videoId], { timeoutMs: 30000 });
  } catch (e) {
    noteFailure(videoId, e);
    throw e;
  }
  if (!info?.url) {
    const e: PythonError = new Error('no upstream URL');
    e.status = 502;
    throw e;
  }
  // Proxy mode streams this live, so the length cap has to hold here too.
  const over = exceedsMediaLimits(info);
  if (over) throw tooLargeError(over);
  capInsert(URL_CACHE, videoId, { info, expires: urlCacheExpiry(info.url) }, URL_CACHE_MAX);
  return info;
}
