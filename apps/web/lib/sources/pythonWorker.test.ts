import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPythonPool,
  WorkerCrashedError,
  WorkerTimeoutError,
  WorkerUnavailableError,
  type PythonPoolOptions,
} from './pythonWorker';

// The kept-running `player.py serve` pool, against fake children: each one
// records the request lines it was sent and answers only when the test says.

class FakeStdin extends EventEmitter {
  lines: { id: number; args: string[]; stream?: boolean }[] = [];
  ended = false;
  write(text: string) {
    for (const line of text.split('\n').filter(Boolean)) this.lines.push(JSON.parse(line));
    return true;
  }
  end() {
    this.ended = true;
  }
}

class FakeWorker extends EventEmitter {
  stdin = new FakeStdin();
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill = vi.fn((signal?: string) => {
    this.killedWith = signal ?? 'SIGTERM';
    return true;
  });
  killedWith: string | null = null;
  /** The id of the request it was sent last. */
  get lastId() {
    return this.stdin.lines.at(-1)!.id;
  }
  send(message: object) {
    this.stdout.emit('data', Buffer.from(JSON.stringify(message) + '\n'));
  }
  answer(stdout: string, { id = this.lastId, code = 0, stderr = '' } = {}) {
    this.send({ id, code, stdout, stderr });
  }
}

let started: FakeWorker[];
let log: ReturnType<typeof vi.fn<(message: string, detail?: Record<string, unknown>) => void>>;

function pool(options: Partial<PythonPoolOptions> = {}) {
  return createPythonPool({
    start: () => {
      const w = new FakeWorker();
      started.push(w);
      return w;
    },
    log,
    maxWorkers: 2,
    ...options,
  });
}

async function settle() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

beforeEach(() => {
  started = [];
  log = vi.fn<(message: string, detail?: Record<string, unknown>) => void>();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('python worker pool', () => {
  it('routes each answer to its request by id and reuses an idle worker', async () => {
    const p = pool();
    const a = p.run(['search', '--', 'a'], 30_000);
    const b = p.run(['album', '--', 'MPREb_b'], 30_000);
    expect(started).toHaveLength(2);
    const [w1, w2] = started;
    expect(w1.stdin.lines[0].args).toEqual(['search', '--', 'a']);
    expect(w2.stdin.lines[0].args).toEqual(['album', '--', 'MPREb_b']);
    expect(w1.lastId).not.toBe(w2.lastId);

    // An answer for an id the worker was not asked is ignored.
    w2.answer('"stray"', { id: w1.lastId });
    w2.answer('{"title":"B"}', { stderr: '[album] ok' });
    w1.answer('[]');
    await expect(a).resolves.toEqual({ code: 0, stdout: '[]', stderr: '' });
    await expect(b).resolves.toEqual({ code: 0, stdout: '{"title":"B"}', stderr: '[album] ok' });
    expect(log).toHaveBeenCalledWith('python worker answered a request it was not asked', expect.anything());

    // Both idle again: the next request goes to the first, no new process.
    const c = p.run(['track', 'x'], 30_000);
    expect(started).toHaveLength(2);
    w1.answer('{}', { code: 3 });
    await expect(c).resolves.toMatchObject({ code: 3 });
  });

  it('hands streamed lines to onLine before the answer', async () => {
    const p = pool();
    const lines: string[] = [];
    const run = p.run(['search', '--stream', '--', 'q'], 30_000, (l) => lines.push(l));
    const [w] = started;
    expect(w.stdin.lines[0].stream).toBe(true);
    w.send({ id: w.lastId, line: '{"part":"songs"}' });
    w.send({ id: w.lastId, line: '{"part":"videos"}' });
    expect(lines).toEqual(['{"part":"songs"}', '{"part":"videos"}']);
    w.answer('');
    await expect(run).resolves.toMatchObject({ code: 0 });
  });

  it('an answer split across chunks is put back together', async () => {
    const p = pool();
    const run = p.run(['track', 'x'], 30_000);
    const [w] = started;
    const text = JSON.stringify({ id: w.lastId, code: 0, stdout: '{"ok":true}', stderr: '' }) + '\n';
    w.stdout.emit('data', Buffer.from(text.slice(0, 10)));
    w.stdout.emit('data', Buffer.from(text.slice(10)));
    await expect(run).resolves.toMatchObject({ stdout: '{"ok":true}' });
  });

  it('a request past its time kills the worker, and the next request gets a new one', async () => {
    vi.useFakeTimers();
    const p = pool();
    const hung = p.run(['info', '--', 'AAAAAAAAAAA'], 1_000).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await hung).toBeInstanceOf(WorkerTimeoutError);
    expect(started[0].killedWith).toBe('SIGKILL');
    expect(p.size()).toBe(0);
    // Its exit after the kill is not a crash.
    started[0].emit('close', null, 'SIGKILL');
    expect(log).not.toHaveBeenCalledWith('python worker exited unexpectedly', expect.anything());

    const next = p.run(['track', 'x'], 1_000);
    expect(started).toHaveLength(2);
    started[1].answer('{}');
    await expect(next).resolves.toMatchObject({ code: 0 });
  });

  it('a worker that dies mid-request fails that request, and the next one works', async () => {
    const p = pool();
    const dying = p.run(['artist', '--', 'UC1'], 30_000).catch((e: unknown) => e);
    started[0].emit('close', 1, null);
    expect(await dying).toBeInstanceOf(WorkerCrashedError);
    expect(p.size()).toBe(0);

    const next = p.run(['artist', '--', 'UC1'], 30_000);
    expect(started).toHaveLength(2);
    started[1].answer('{"name":"A"}');
    await expect(next).resolves.toMatchObject({ stdout: '{"name":"A"}' });
  });

  it('a worker nobody used for the idle time exits', async () => {
    vi.useFakeTimers();
    const p = pool({ idleMs: 10 * 60_000 });
    const run = p.run(['track', 'x'], 30_000);
    started[0].answer('{}');
    await run;
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(started[0].stdin.ended).toBe(false);

    // A request in between starts the idle clock over.
    const again = p.run(['track', 'y'], 30_000);
    started[0].answer('{}');
    await again;
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(started[0].stdin.ended).toBe(false);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(started[0].stdin.ended).toBe(true);
    expect(p.size()).toBe(0);
    started[0].emit('close', 0, null);
    expect(log).not.toHaveBeenCalled();
    // A worker that ignores end of input is killed.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(started[0].kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('a worker that served maxRequests is replaced', async () => {
    const p = pool({ maxRequests: 2 });
    for (const id of ['a', 'b']) {
      const run = p.run(['track', id], 30_000);
      started[0].answer('{}');
      await run;
    }
    expect(started[0].stdin.ended).toBe(true);
    const run = p.run(['track', 'c'], 30_000);
    expect(started).toHaveLength(2);
    started[1].answer('{}');
    await run;
  });

  it('a worker older than maxAgeMs is replaced after its current request', async () => {
    vi.useFakeTimers();
    const p = pool({ maxAgeMs: 60 * 60_000 });
    const first = p.run(['track', 'a'], 30_000);
    started[0].answer('{}');
    await first;
    // Kept busy just past the hour: it finishes that request, then goes.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const late = p.run(['track', 'b'], 2 * 60 * 60_000);
    await vi.advanceTimersByTimeAsync(56 * 60_000);
    expect(started[0].stdin.ended).toBe(false);
    started[0].answer('{}');
    await expect(late).resolves.toMatchObject({ code: 0 });
    expect(started[0].stdin.ended).toBe(true);
    const next = p.run(['track', 'c'], 30_000);
    expect(started).toHaveLength(2);
    started[1].answer('{}');
    await next;
  });

  it('an idle worker that passed maxAgeMs is not handed a request', async () => {
    let t = 0;
    const p = pool({ maxAgeMs: 1_000, idleMs: 60_000, now: () => t });
    const first = p.run(['track', 'a'], 30_000);
    started[0].answer('{}');
    await first;
    t = 2_000;
    const next = p.run(['track', 'b'], 30_000);
    expect(started[0].stdin.ended).toBe(true);
    expect(started).toHaveLength(2);
    expect(started[1].stdin.lines[0].args).toEqual(['track', 'b']);
    started[1].answer('{}');
    await next;
  });

  it('runs one worker unless told otherwise', async () => {
    const p = createPythonPool({ start: () => { const w = new FakeWorker(); started.push(w); return w; } });
    const a = p.run(['track', 'a'], 30_000);
    await expect(p.run(['track', 'b'], 30_000)).rejects.toBeInstanceOf(WorkerUnavailableError);
    expect(started).toHaveLength(1);
    started[0].answer('{}');
    await a;
  });

  it('refresh replaces idle workers now and busy ones after their answer', async () => {
    const p = pool();
    const idle = p.run(['track', 'a'], 30_000);
    const busy = p.run(['track', 'b'], 30_000);
    started[0].answer('{}');
    await idle;
    p.refresh();
    expect(started[0].stdin.ended).toBe(true);
    expect(started[1].stdin.ended).toBe(false);
    started[1].answer('{}');
    await expect(busy).resolves.toMatchObject({ code: 0 });
    expect(started[1].stdin.ended).toBe(true);
    expect(p.size()).toBe(0);
    const next = p.run(['track', 'c'], 30_000);
    expect(started).toHaveLength(3);
    started[2].answer('{}');
    await next;
  });

  it('never runs more than maxWorkers; a request with none free is handed back', async () => {
    const p = pool();
    const busy = [p.run(['track', 'a'], 30_000), p.run(['track', 'b'], 30_000)];
    await expect(p.run(['track', 'c'], 30_000)).rejects.toBeInstanceOf(WorkerUnavailableError);
    expect(started).toHaveLength(2);
    for (const w of started) w.answer('{}');
    await Promise.all(busy);
  });

  it('a worker that cannot start hands the request back, and repeated failures rest the pool', async () => {
    vi.useFakeTimers();
    const p = pool({ crashLimit: 3, restMs: 60_000 });
    // python missing: the child reports an error instead of starting.
    for (let i = 0; i < 2; i++) {
      const run = p.run(['track', 'x'], 30_000).catch((e: unknown) => e);
      started.at(-1)!.emit('error', new Error('spawn python ENOENT'));
      started.at(-1)!.emit('close', -2, null);
      expect(await run).toBeInstanceOf(WorkerUnavailableError);
    }
    // start() itself throwing is the third failure in a row.
    const throwing = createPythonPool({ start: () => { throw new Error('EMFILE'); } });
    await expect(throwing.run(['track', 'x'], 30_000)).rejects.toBeInstanceOf(WorkerUnavailableError);

    const third = p.run(['track', 'x'], 30_000).catch((e: unknown) => e);
    started.at(-1)!.emit('close', 1, null); // dies before answering
    expect(await third).toBeInstanceOf(WorkerCrashedError);

    // Three failures within a minute: resting, nothing is started.
    const count = started.length;
    await expect(p.run(['track', 'x'], 30_000)).rejects.toBeInstanceOf(WorkerUnavailableError);
    expect(started).toHaveLength(count);
    expect(log).toHaveBeenCalledWith('python worker keeps failing; one-shot helpers for a while', expect.anything());

    await vi.advanceTimersByTimeAsync(60_000);
    const back = p.run(['track', 'x'], 30_000);
    expect(started).toHaveLength(count + 1);
    started.at(-1)!.answer('{}');
    await expect(back).resolves.toMatchObject({ code: 0 });
  });

  it('a refused request is handed back for the one-shot path', async () => {
    const p = pool();
    const run = p.run(['track', 'x'], 30_000);
    started[0].send({ id: started[0].lastId, error: 'bad request: not JSON' });
    await expect(run).rejects.toBeInstanceOf(WorkerUnavailableError);
    await settle();
    expect(p.size()).toBe(1);
  });
});
