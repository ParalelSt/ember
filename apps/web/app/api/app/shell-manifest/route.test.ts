// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NextRequest } from 'next/server';

vi.mock('@/lib/logger/withRequestLog', () => ({ withRequestLog: (_route: string, handler: unknown) => handler }));
const { GET } = await import('./route');
const { listStaticFiles } = await import('@/lib/shellManifest');

// The shell service worker stores every file this lists, so it has to name
// the lazily loaded chunks too, spell route chunks the way Next's script
// tags do, and refuse to describe a build that is not there.

let root: string;
let cwd: string;

function write(rel: string): void {
  const file = path.join(root, '.next', 'static', rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-shell-manifest-'));
  cwd = process.cwd();
  process.chdir(root);
});

afterEach(() => {
  process.chdir(cwd);
  fs.rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('GET /api/app/shell-manifest', () => {
  it('lists every static file of the running build with its build id', async () => {
    vi.stubEnv('NEXT_PUBLIC_BUILD_ID', '0.7.56-abc1234');
    write('chunks/main-1a2b.js');
    write('chunks/lazy/NowPlaying-9f9f.js');
    write('css/app-77.css');
    write('media/inter-latin.woff2');
    write('0.7.56-abc1234/_buildManifest.js');
    write('chunks/main-1a2b.js.map');
    const res = await GET({} as NextRequest, {} as never);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body.buildId).toBe('0.7.56-abc1234');
    expect(body.files).toEqual([
      '/_next/static/0.7.56-abc1234/_buildManifest.js',
      '/_next/static/chunks/lazy/NowPlaying-9f9f.js',
      '/_next/static/chunks/main-1a2b.js',
      '/_next/static/css/app-77.css',
      '/_next/static/media/inter-latin.woff2',
    ]);
  });

  it('spells route chunks the way Next writes them in script tags', async () => {
    write('chunks/app/(app)/playlist/[id]/page-5c.js');
    expect(await listStaticFiles(path.join(root, '.next', 'static'))).toEqual([
      '/_next/static/chunks/app/(app)/playlist/%5Bid%5D/page-5c.js',
    ]);
  });

  it('answers 503 with no build id, so the worker never installs an empty snapshot', async () => {
    vi.stubEnv('NEXT_PUBLIC_BUILD_ID', '');
    write('chunks/main-1a2b.js');
    expect((await GET({} as NextRequest, {} as never)).status).toBe(503);
  });

  it('answers 503 when there is no build on disk', async () => {
    vi.stubEnv('NEXT_PUBLIC_BUILD_ID', '0.7.56-abc1234');
    expect((await GET({} as NextRequest, {} as never)).status).toBe(503);
  });
});
