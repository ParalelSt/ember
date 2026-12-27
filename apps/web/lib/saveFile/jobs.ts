import 'server-only';

/** Save-file builds run in the background (fetch, wait for the save lane,
 *  ffmpeg: easily longer than a phone or desktop waits for headers). The
 *  route waits a little for a build, then answers 202 "building", and the
 *  client asks again; asking again finds the same build here. */

export const SAVE_JOB_TIMING = {
  /** How long a request waits for a build before answering 202. */
  waitMs: 10_000,
  /** A finished build is remembered this long (the file it made is served
   *  to the poll that comes for it, even one not kept as finished). */
  keepDoneMs: 10 * 60_000,
};

interface Job {
  promise: Promise<string>;
  state: 'running' | 'done' | 'failed';
  file?: string;
  error?: unknown;
  at: number;
}

const KEY = Symbol.for('ember.saveFileJobs');
const jobs: Map<string, Job> = ((globalThis as Record<symbol, unknown>)[KEY] ??= new Map<string, Job>()) as Map<string, Job>;

/** The build for `key`, started with `start` when there is none. */
export function saveJob(key: string, start: () => Promise<string>): Job {
  const known = peekSaveJob(key);
  if (known) return known;
  const job: Job = { promise: Promise.resolve(''), state: 'running', at: Date.now() };
  job.promise = start().then(
    (file) => {
      Object.assign(job, { state: 'done', file, at: Date.now() });
      return file;
    },
    (error: unknown) => {
      Object.assign(job, { state: 'failed', error, at: Date.now() });
      throw error;
    },
  );
  // Nobody may be waiting when it fails: the next ask reads the error.
  job.promise.catch(() => {});
  jobs.set(key, job);
  return job;
}

export function peekSaveJob(key: string): Job | null {
  const job = jobs.get(key);
  if (!job) return null;
  if (job.state === 'done' && Date.now() - job.at > SAVE_JOB_TIMING.keepDoneMs) {
    jobs.delete(key);
    return null;
  }
  return job;
}

/** The file when the build finishes within `waitMs`, null when it is still
 *  running. A failed build throws its error once and is forgotten, so the
 *  next ask tries again. */
export async function waitSaveJob(key: string, job: Job, waitMs = SAVE_JOB_TIMING.waitMs): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((r) => { timer = setTimeout(() => r(null), waitMs); });
  try {
    return await Promise.race([job.promise, late]);
  } catch (e) {
    if (jobs.get(key) === job) jobs.delete(key);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Tests only. */
export function _resetSaveJobs(): void {
  jobs.clear();
}
