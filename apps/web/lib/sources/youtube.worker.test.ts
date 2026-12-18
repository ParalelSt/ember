import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// runPython with the kept-running helper (one by default, PYTHON_WORKERS):
// interactive calls go to `player.py serve`, and anything the helper cannot
// take, or fails, still runs one-shot.

vi.mock('@/lib/logger/server', () => ({ serverLogger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

type Reply = (req: { id: number; args: string[]; stream?: boolean }, child: FakeChild) => void;

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  kill = vi.fn();
  ended = false;
  stdin: (EventEmitter & { write(t: string): boolean; end(): void }) | null = null;
  send(message: object) {
    this.stdout.emit('data', Buffer.from(JSON.stringify(message) + '\n'));
  }
}

let spawns: string[][] = [];
let serveReply: Reply | 'fail-to-start';
let oneShotStdout = '[]';
let oneShot: { code: number; stderr: string } = { code: 0, stderr: '' };
const children: FakeChild[] = [];

const TRACK = { videoId: 'AAAAAAAAAAA', title: 'Song', artist: 'Artist', artworkUrl: 'x', durationSec: 100 };

vi.mock('node:child_process', () => {
  const spawn = vi.fn((_cmd: string, args: string[]) => {
    spawns.push(args.slice(1));
    const child = new FakeChild();
    children.push(child);
    if (args[1] === 'serve') {
      const stdin = Object.assign(new EventEmitter(), {
        write(text: string) {
          const req = JSON.parse(text);
          const reply = serveReply;
          if (reply !== 'fail-to-start') queueMicrotask(() => reply(req, child));
          return true;
        },
        end() { child.ended = true; },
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
        if (oneShot.stderr) child.stderr.emit('data', Buffer.from(oneShot.stderr));
        child.emit('close', oneShot.code);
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
  delete process.env.PYTHON_WORKERS; // the default: one helper
  spawns = [];
  children.length = 0;
  oneShotStdout = '[]';
  oneShot = { code: 0, stderr: '' };
  serveReply = (req, child) => child.send({ id: req.id, code: 0, stdout: JSON.stringify([TRACK]), stderr: '' });
});

afterEach(() => {
  vi.useRealTimers();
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

  it('runs one helper by default: a second search at the same time goes one-shot', async () => {
    oneShotStdout = JSON.stringify([TRACK]);
    let held: (() => void) | null = null;
    serveReply = (req, child) => {
      held = () => child.send({ id: req.id, code: 0, stdout: JSON.stringify([TRACK]), stderr: '' });
    };
    const { searchTracks } = await import('./youtube');
    const first = searchTracks('first');
    await new Promise((r) => setTimeout(r, 0));
    expect(await searchTracks('second')).toHaveLength(1);
    held!();
    expect(await first).toHaveLength(1);
    expect(spawns).toEqual([['serve'], ['search', '--limit', '30', '--', 'second']]);
  });

  it('a command the helper fails is run once more one-shot, and its answer wins', async () => {
    serveReply = (req, child) => child.send({ id: req.id, code: 1, stdout: '', stderr: 'ERROR: HTTP Error 403: Forbidden' });
    oneShotStdout = JSON.stringify({ url: 'https://example.invalid/a', expiresAt: null });
    const { resolveStreamUrl } = await import('./youtube');
    await expect(resolveStreamUrl('AAAAAAAAAAA')).resolves.toMatchObject({ url: 'https://example.invalid/a' });
    expect(spawns).toEqual([['serve'], ['info', '--', 'AAAAAAAAAAA']]);
  });

  it('a failure the one-shot run repeats reads like a failed one-shot run', async () => {
    const stderr = 'Traceback...\nERROR: [youtube] AAAAAAAAAAA: Video unavailable';
    serveReply = (req, child) => child.send({ id: req.id, code: 1, stdout: '', stderr });
    oneShot = { code: 1, stderr };
    const { resolveStreamUrl } = await import('./youtube');
    await expect(resolveStreamUrl('AAAAAAAAAAA')).rejects.toMatchObject({ status: 410 });
    expect(spawns.map((a) => a[0])).toEqual(['serve', 'info']);
  });

  it('a helper that dies mid-request is retried one-shot', async () => {
    serveReply = (_req, child) => child.emit('close', 1, null);
    oneShotStdout = JSON.stringify([TRACK]);
    const { searchTracks } = await import('./youtube');
    expect(await searchTracks('crash')).toHaveLength(1);
    expect(spawns).toEqual([['serve'], ['search', '--limit', '30', '--', 'crash']]);
  });

  it('a streamed search that already showed parts is not run twice', async () => {
    serveReply = (req, child) => {
      child.send({ id: req.id, line: JSON.stringify({ part: 'songs', tracks: [TRACK] }) });
      child.send({ id: req.id, code: 1, stdout: '', stderr: 'ERROR: HTTP Error 403: Forbidden' });
    };
    const { searchTrackParts } = await import('./youtube');
    const parts = searchTrackParts('half');
    expect(await parts.songs).toHaveLength(1);
    await expect(parts.videos).rejects.toMatchObject({ status: 502 });
    expect(spawns).toEqual([['serve']]);
  });

  it('a new yt-dlp (or player.py) replaces the running helper', async () => {
    const venv = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-venv-'));
    const versionFile = path.join(venv, 'lib', 'python3.13', 'site-packages', 'yt_dlp', 'version.py');
    fs.mkdirSync(path.dirname(versionFile), { recursive: true });
    fs.writeFileSync(versionFile, "__version__ = '2026.11.01'\n");
    process.env.PYTHON_BIN = path.join(venv, 'bin', 'python');
    try {
      vi.useFakeTimers({ toFake: ['Date'] });
      const { searchTracks } = await import('./youtube');
      await searchTracks('before');
      await searchTracks('same version');
      expect(spawns).toEqual([['serve']]);

      fs.writeFileSync(versionFile, "__version__ = '2026.12.15'\n");
      // Looked at again only every few seconds.
      await searchTracks('too soon');
      expect(spawns).toEqual([['serve']]);
      vi.setSystemTime(Date.now() + 6_000);
      await searchTracks('after');
      expect(children[0].ended).toBe(true);
      expect(spawns).toEqual([['serve'], ['serve']]);
    } finally {
      delete process.env.PYTHON_BIN;
      fs.rmSync(venv, { recursive: true, force: true });
    }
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
