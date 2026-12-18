import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// runPython with the kept-running helpers on (PYTHON_WORKERS): interactive
// calls go to `player.py serve`, and anything the pool cannot take still runs
// one-shot.

vi.mock('@/lib/logger/server', () => ({ serverLogger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

type Reply = (req: { id: number; args: string[]; stream?: boolean }, child: FakeChild) => void;

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill = vi.fn();
  stdin: (EventEmitter & { write(t: string): boolean; end(): void }) | null = null;
  send(message: object) {
    this.stdout.emit('data', Buffer.from(JSON.stringify(message) + '\n'));
  }
}

let spawns: string[][] = [];
let serveReply: Reply | 'fail-to-start';
let oneShotStdout = '[]';

const TRACK = { videoId: 'AAAAAAAAAAA', title: 'Song', artist: 'Artist', artworkUrl: 'x', durationSec: 100 };

vi.mock('node:child_process', () => {
  const spawn = vi.fn((_cmd: string, args: string[]) => {
    spawns.push(args.slice(1));
    const child = new FakeChild();
    if (args[1] === 'serve') {
      const stdin = Object.assign(new EventEmitter(), {
        write(text: string) {
          const req = JSON.parse(text);
          const reply = serveReply;
          if (reply !== 'fail-to-start') queueMicrotask(() => reply(req, child));
          return true;
        },
        end() {},
      });
      child.stdin = stdin;
      if (serveReply === 'fail-to-start') {
        queueMicrotask(() => {
          child.emit('error', new Error('spawn python ENOENT'));
          child.emit('close', -2, null);
        });
      }
    } else {
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from(oneShotStdout));
        child.emit('close', 0);
      });
    }
    return child;
  });
  return { spawn, default: { spawn } };
});

beforeEach(() => {
  vi.resetModules();
  const g = globalThis as Record<symbol, unknown>;
  delete g[Symbol.for('ember.pythonLanes')];
  delete g[Symbol.for('ember.pythonPool')];
  process.env.PYTHON_WORKERS = '2';
  spawns = [];
  oneShotStdout = '[]';
  serveReply = (req, child) => child.send({ id: req.id, code: 0, stdout: JSON.stringify([TRACK]), stderr: '' });
});

afterEach(() => {
  process.env.PYTHON_WORKERS = '0';
  const g = globalThis as Record<symbol, unknown>;
  delete g[Symbol.for('ember.pythonPool')];
});

describe('runPython through the kept-running helper', () => {
  it('searches go to one serve process instead of one process each', async () => {
    const { searchTracks } = await import('./youtube');
    expect(await searchTracks('one')).toHaveLength(1);
    expect(await searchTracks('two')).toHaveLength(1);
    expect(spawns).toEqual([['serve']]);
  });

  it('the streamed search hands its parts over as the helper sends them', async () => {
    serveReply = (req, child) => {
      child.send({ id: req.id, line: JSON.stringify({ part: 'songs', tracks: [TRACK] }) });
      child.send({ id: req.id, line: JSON.stringify({ part: 'artists', artists: [] }) });
      child.send({ id: req.id, line: JSON.stringify({ part: 'videos', tracks: [] }) });
      child.send({ id: req.id, code: 0, stdout: '', stderr: '' });
    };
    const { searchTrackParts } = await import('./youtube');
    const parts = searchTrackParts('streamed');
    expect((await parts.songs).map((t) => t.title)).toEqual(['Song']);
    expect(await parts.videos).toEqual([]);
    expect(spawns).toEqual([['serve']]);
  });

  it('a failing command reads like a failed one-shot run', async () => {
    serveReply = (req, child) => child.send({
      id: req.id, code: 1, stdout: '', stderr: 'Traceback...\nERROR: [youtube] AAAAAAAAAAA: Video unavailable',
    });
    const { resolveStreamUrl } = await import('./youtube');
    await expect(resolveStreamUrl('AAAAAAAAAAA')).rejects.toMatchObject({ status: 410 });
  });

  it('falls back to a one-shot process when the helper cannot start', async () => {
    serveReply = 'fail-to-start';
    oneShotStdout = JSON.stringify([TRACK]);
    const { searchTracks } = await import('./youtube');
    expect(await searchTracks('fallback')).toHaveLength(1);
    expect(spawns).toEqual([['serve'], ['search', '--limit', '30', '--', 'fallback']]);
  });

  it('bulk work and the trending chart stay one-shot', async () => {
    oneShotStdout = JSON.stringify({ results: {}, failed: [], busy: false });
    const { classifyVideos } = await import('./youtube');
    await classifyVideos(['AAAAAAAAAAA']);
    expect(spawns.map((a) => a[0])).toEqual(['classify']);
  });

  it('PYTHON_WORKERS=0 keeps every call one-shot', async () => {
    process.env.PYTHON_WORKERS = '0';
    oneShotStdout = JSON.stringify([TRACK]);
    const { searchTracks } = await import('./youtube');
    await searchTracks('plain');
    expect(spawns).toEqual([['search', '--limit', '30', '--', 'plain']]);
  });
});
