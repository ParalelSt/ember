/** A small pool of long-lived `player.py serve` helpers.
 *
 *  Every YouTube call used to start `python player.py <command>`: a new
 *  interpreter, the imports (ytmusicapi, yt-dlp) and a YTMusic client each
 *  time, about 0.7 s before any real work. A worker pays that once and then
 *  answers requests over NDJSON (see "SERVE" in player.py):
 *
 *    -> {"id": 7, "args": ["search", ...], "stream": true?}
 *    <- {"id": 7, "line": "..."}                       (stream mode, any number)
 *    <- {"id": 7, "code": 0, "stdout": "...", "stderr": "..."}
 *
 *  The answer is exactly what a one-shot run would have exited with and
 *  printed, so the caller reads it the same way.
 *
 *  Resources stay small on purpose: at most `maxWorkers` processes (1 by default), each
 *  serving one request at a time; a worker nobody used for `idleMs`
 *  (10 minutes) exits, and so does one that has served `maxRequests` or
 *  lived `maxAgeMs` (1 hour: fresh memory, and a YouTube Music session or
 *  cookies that cannot go stale). Nothing polls: timers only.
 *
 *  When no worker can take a request right now (all busy, one failed to
 *  start, or the pool is resting after repeated crashes), `run` rejects with
 *  WorkerUnavailableError before anything was sent, and the caller runs the
 *  old one-shot process instead. */
import type { EventEmitter } from 'node:events';

export interface WorkerAnswer {
  code: number;
  stdout: string;
  stderr: string;
}

/** The pool could not take the request; nothing ran. Use the one-shot path. */
export class WorkerUnavailableError extends Error {}
/** The request ran past its time; its worker was killed. */
export class WorkerTimeoutError extends Error {}
/** The worker died while answering the request. */
export class WorkerCrashedError extends Error {}

/** The parts of a ChildProcess the pool uses (a fake one in tests). */
export interface WorkerChild extends EventEmitter {
  stdin: (EventEmitter & { write(text: string): unknown; end(): unknown }) | null;
  stdout: (EventEmitter & { setEncoding?(encoding: BufferEncoding): unknown }) | null;
  stderr: EventEmitter | null;
  kill(signal?: NodeJS.Signals): unknown;
}

export interface PythonPoolOptions {
  /** Starts one `player.py serve`. */
  start: () => WorkerChild;
  maxWorkers?: number;
  idleMs?: number;
  maxRequests?: number;
  /** A worker this old is replaced after its current request. */
  maxAgeMs?: number;
  /** This many crashes or failed starts within `crashWindowMs` rest the
   *  pool for `restMs` (every request goes one-shot meanwhile). */
  crashLimit?: number;
  crashWindowMs?: number;
  restMs?: number;
  /** A worker's live stderr (its logs). */
  onStderr?: (text: string) => void;
  log?: (message: string, detail?: Record<string, unknown>) => void;
  now?: () => number;
}

export interface PythonPool {
  run(args: string[], timeoutMs: number, onLine?: (line: string) => void): Promise<WorkerAnswer>;
  /** Live workers. */
  size(): number;
  /** Replace every worker with a fresh one (player.py changed): idle ones
   *  exit now, busy ones after their answer. */
  refresh(): void;
  /** Stop every worker (pending requests reject as crashed). */
  close(): void;
}

interface Pending {
  id: number;
  resolve: (answer: WorkerAnswer) => void;
  reject: (e: Error) => void;
  onLine?: (line: string) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface Worker {
  child: WorkerChild;
  pending: Pending | null;
  buffer: string;
  served: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** Set once the pool let go of it (killed, retired or found dead). */
  gone: boolean;
  /** The pool ended it on purpose: its exit is not a crash. */
  retiring: boolean;
  /** Exit after the request it is answering (see refresh). */
  stale: boolean;
  startedAt: number;
}

function unref(timer: ReturnType<typeof setTimeout>) {
  (timer as { unref?: () => void }).unref?.();
}

export function createPythonPool({
  start,
  maxWorkers = 1,
  idleMs = 10 * 60_000,
  maxRequests = 500,
  maxAgeMs = 60 * 60_000,
  crashLimit = 3,
  crashWindowMs = 60_000,
  restMs = 60_000,
  onStderr,
  log,
  now = Date.now,
}: PythonPoolOptions): PythonPool {
  const workers: Worker[] = [];
  let nextId = 0;
  let failures: number[] = [];
  let restUntil = 0;

  function noteFailure(why: string) {
    const t = now();
    failures = [...failures.filter((at) => t - at < crashWindowMs), t];
    if (failures.length >= crashLimit) {
      failures = [];
      restUntil = t + restMs;
      log?.('python worker keeps failing; one-shot helpers for a while', { why, restMs });
    }
  }

  function remove(w: Worker) {
    w.gone = true;
    if (w.idleTimer) clearTimeout(w.idleTimer);
    w.idleTimer = null;
    const i = workers.indexOf(w);
    if (i >= 0) workers.splice(i, 1);
  }

  /** End a worker on purpose: end of input lets it exit cleanly (its
   *  atexit hooks run); a kill follows if it does not. */
  function retire(w: Worker) {
    if (w.gone) return;
    w.retiring = true;
    remove(w);
    try {
      w.child.stdin?.end();
    } catch {
      // already closed
    }
    unref(setTimeout(() => w.child.kill('SIGKILL'), 5_000));
  }

  function kill(w: Worker) {
    w.retiring = true;
    remove(w);
    w.child.kill('SIGKILL');
  }

  function settle(w: Worker): Pending | null {
    const p = w.pending;
    w.pending = null;
    if (p) clearTimeout(p.timer);
    return p;
  }

  /** Due for a fresh process: replaced, used up, or too old. */
  function worn(w: Worker): boolean {
    return w.stale || w.served >= maxRequests || now() - w.startedAt >= maxAgeMs;
  }

  function becomeIdle(w: Worker) {
    if (w.gone) return;
    if (worn(w)) return retire(w);
    w.idleTimer = setTimeout(() => retire(w), idleMs);
    unref(w.idleTimer);
  }

  function onMessage(w: Worker, text: string) {
    if (!text.trim()) return;
    let msg: { id?: unknown; line?: unknown; code?: unknown; stdout?: unknown; stderr?: unknown; error?: unknown };
    try {
      msg = JSON.parse(text);
    } catch {
      log?.('python worker printed a line that is not JSON', { line: text.slice(0, 200) });
      return;
    }
    const p = w.pending;
    if (!p || msg.id !== p.id) {
      log?.('python worker answered a request it was not asked', { id: msg.id });
      return;
    }
    if (typeof msg.line === 'string') {
      p.onLine?.(msg.line);
      return;
    }
    settle(w);
    w.served += 1;
    if (typeof msg.code === 'number' && typeof msg.stdout === 'string') {
      p.resolve({ code: msg.code, stdout: msg.stdout, stderr: typeof msg.stderr === 'string' ? msg.stderr : '' });
    } else {
      // The worker refused the request itself: a bug on this side, and the
      // one-shot path still does the job.
      p.reject(new WorkerUnavailableError(`python worker refused the request: ${String(msg.error ?? 'bad answer')}`));
    }
    becomeIdle(w);
  }

  function spawnWorker(): Worker | null {
    let child: WorkerChild;
    try {
      child = start();
    } catch (e) {
      noteFailure(e instanceof Error ? e.message : String(e));
      return null;
    }
    const w: Worker = { child, pending: null, buffer: '', served: 0, idleTimer: null, gone: false, retiring: false, stale: false, startedAt: now() };
    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk: Buffer | string) => {
      w.buffer += chunk.toString();
      const lines = w.buffer.split('\n');
      w.buffer = lines.pop() ?? '';
      for (const line of lines) onMessage(w, line);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => onStderr?.(chunk.toString()));
    // Writing to a worker that just died fails on stdin; the exit below is
    // what reports it, so the stream error itself must not crash the server.
    child.stdin?.on('error', () => {});
    // Could not start at all (python missing): nothing ran, so the request
    // can still go one-shot.
    // Node may follow 'error' with 'close': only the first one counts.
    let ended = false;
    child.on('error', (e: Error) => {
      if (ended) return;
      ended = true;
      const wasRetiring = w.retiring;
      remove(w);
      const p = settle(w);
      if (wasRetiring && !p) return;
      noteFailure(e.message);
      log?.('python worker could not start', { error: e.message });
      p?.reject(new WorkerUnavailableError(`python worker could not start: ${e.message}`));
    });
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (ended) return;
      ended = true;
      const wasRetiring = w.retiring;
      remove(w);
      const p = settle(w);
      if (wasRetiring && !p) return;
      noteFailure(`exit ${code ?? signal ?? '?'}`);
      log?.('python worker exited unexpectedly', { code, signal, busy: Boolean(p) });
      p?.reject(new WorkerCrashedError('the media helper stopped unexpectedly'));
    });
    workers.push(w);
    return w;
  }

  return {
    run(args, timeoutMs, onLine) {
      return new Promise<WorkerAnswer>((resolve, reject) => {
        if (now() < restUntil) return reject(new WorkerUnavailableError('python workers are resting after crashes'));
        // The first idle worker in order, so under light load the second
        // one stays unused and its idle timer lets it go.
        // An idle worker that got too old while waiting goes now.
        for (const x of [...workers]) if (!x.pending && worn(x)) retire(x);
        let w = workers.find((x) => !x.pending && !x.gone) ?? null;
        if (!w && workers.length < maxWorkers) w = spawnWorker();
        if (!w) return reject(new WorkerUnavailableError('no python worker free'));
        if (w.idleTimer) clearTimeout(w.idleTimer);
        w.idleTimer = null;
        const id = ++nextId;
        const worker = w;
        const timer = setTimeout(() => {
          if (worker.pending?.id !== id) return;
          settle(worker);
          kill(worker);
          reject(new WorkerTimeoutError('python timed out'));
        }, timeoutMs);
        worker.pending = { id, resolve, reject, onLine, timer };
        const line = JSON.stringify(onLine ? { id, args, stream: true } : { id, args }) + '\n';
        try {
          worker.child.stdin?.write(line);
        } catch (e) {
          // A stdin that is already gone; its exit settles this request
          // too, but nothing ran, so hand it back for the one-shot path.
          settle(worker);
          kill(worker);
          reject(new WorkerUnavailableError(`python worker unreachable: ${e instanceof Error ? e.message : String(e)}`));
        }
      });
    },
    size: () => workers.length,
    refresh() {
      for (const w of [...workers]) {
        w.stale = true;
        if (!w.pending) retire(w);
      }
    },
    close() {
      for (const w of [...workers]) {
        const p = settle(w);
        kill(w);
        p?.reject(new WorkerCrashedError('the media helper stopped'));
      }
    },
  };
}
