import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { collectHealth } from './collector';
import { aggregateHealth, recordHealthSample, safeParseHealthLines, stopHealthSampler } from './sampler';
import type { HealthSample } from './types';

const dirs: string[] = [];
function temp() { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-health-')); dirs.push(d); return d; }
function put(file: string, text: string) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
function procStat(pid: number, ppid = 1, rss = 20, cpu = 100) {
  const f = Array(22).fill('0'); f[0] = 'S'; f[1] = String(ppid); f[11] = String(cpu); f[12] = '0'; f[19] = '100'; f[21] = String(rss);
  return `${pid} (python worker) ${f.join(' ')}\n`;
}
function linuxFixture() {
  const root = temp(), proc = path.join(root, 'proc'), cgroup = path.join(root, 'sys/fs/cgroup');
  put(path.join(proc, 'meminfo'), 'MemTotal: 1000 kB\nMemAvailable: 500 kB\nSwapTotal: 200 kB\nSwapFree: 150 kB\n');
  put(path.join(proc, 'loadavg'), '0.10 0.20 0.30 1/10 20');
  put(path.join(proc, 'uptime'), '5000.0 1.0');
  put(path.join(proc, '42/stat'), procStat(42)); put(path.join(proc, '42/status'), 'PPid:\t1\n'); put(path.join(proc, '42/cgroup'), '0::/ember.slice\n');
  put(path.join(proc, '42/comm'), 'next-server');
  put(path.join(cgroup, 'ember.slice/memory.max'), '900000'); put(path.join(cgroup, 'ember.slice/memory.current'), '400000');
  put(path.join(cgroup, 'ember.slice/memory.events'), 'low 2\nhigh 1\n'); put(path.join(cgroup, 'ember.slice/cpu.max'), 'max 100000');
  put(path.join(root, 'logs/pocketbase.pid'), '43'); put(path.join(proc, '43/stat'), procStat(43)); put(path.join(proc, '43/status'), 'PPid:\t1\n'); put(path.join(proc, '43/comm'), 'pocketbase');
  return { root, proc, cgroup };
}
afterEach(() => { stopHealthSampler(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('health collector', () => {
  it('reads Linux host and cgroup fixtures and discovers PocketBase and Python children', () => {
    const f = linuxFixture();
    put(path.join(f.proc, '44/stat'), procStat(44, 42, 30, 130)); put(path.join(f.proc, '44/status'), 'PPid:\t42\n'); put(path.join(f.proc, '44/comm'), 'python3');
    const sample = collectHealth({ platform: 'linux', procRoot: f.proc, cgroupRoot: f.cgroup, root: f.root, nodePid: 42, now: 1000 });
    expect(sample.host.memoryTotalBytes).toBe(1024000);
    expect(sample.cgroup).toMatchObject({ path: '/ember.slice', memoryLimitBytes: 900000, memoryCurrentBytes: 400000, memoryEvents: { low: 2 }, allocation: 'explicit cgroup limit detected' });
    expect(sample.processes.map(p => p.role)).toEqual(expect.arrayContaining(['next', 'pocketbase', 'python']));
  });

  it('marks Linux-only values unavailable off Linux while retaining Node metrics', () => {
    const sample = collectHealth({ platform: 'darwin' });
    expect(sample.node.heapUsedBytes).toBeGreaterThan(0);
    expect(sample.host.memoryTotalBytes).toBeNull(); expect(sample.folders.every(x => x.estimate === 'unavailable')).toBe(true);
    expect(sample.cgroup.allocation).toBe('unavailable on this platform');
  });

  it('tolerates a process exiting between inventory and stat reads', () => {
    const f = linuxFixture(); fs.rmSync(path.join(f.proc, '42/stat'));
    const sample = collectHealth({ platform: 'linux', procRoot: f.proc, cgroupRoot: f.cgroup, root: f.root, nodePid: 42 });
    expect(sample.processes.map(p => p.pid)).not.toContain(42);
  });

  it('bounds folder scans, excludes symlinks and estimates growth only with history', () => {
    const f = linuxFixture(), music = path.join(f.root, 'music'); fs.mkdirSync(music); fs.writeFileSync(path.join(music, 'a'), '1234');
    const outside = path.join(f.root, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'secret'), 'x'.repeat(100)); fs.symlinkSync(outside, path.join(music, 'linked'));
    process.env.MUSIC_DIR = music;
    const first = collectHealth({ platform: 'linux', procRoot: f.proc, cgroupRoot: f.cgroup, root: f.root, nodePid: 42, now: 10_000 });
    expect(first.folders.find(x => x.key === 'music')?.sizeBytes).toBe(4);
    expect(first.folders.find(x => x.key === 'music')?.estimate).toBe('insufficient history');
    fs.writeFileSync(path.join(music, 'b'), '5678');
    const second = collectHealth({ platform: 'linux', procRoot: f.proc, cgroupRoot: f.cgroup, root: f.root, nodePid: 42, now: 86410_000 });
    expect(second.folders.find(x => x.key === 'music')?.growthBytesPerDay).toBe(4);
    delete process.env.MUSIC_DIR;
  });

  it('builds min, max, average and last aggregates and skips corrupt persisted lines', () => {
    const base = collectHealth({ platform: 'darwin' });
    const sample = (at: number, n: number): HealthSample => ({ ...base, sampledAt: new Date(at).toISOString(), node: { ...base.node, heapUsedBytes: n } });
    expect(aggregateHealth([sample(0, 1), sample(1, 3)])?.values['node.heapUsedBytes']).toEqual({ min: 1, max: 3, avg: 2, last: 3 });
    expect(safeParseHealthLines('broken\n{"schemaVersion":1,"from":"a","to":"b","values":{}}')).toHaveLength(1);
  });

  it('prunes health files older than seven days when persisting an aggregate', () => {
    const dir = temp(), stale = path.join(dir, 'health-2020-01-01.jsonl'); fs.writeFileSync(stale, '{}\n');
    const base = collectHealth({ platform: 'darwin' }), now = Date.now();
    const sample = (at: number): HealthSample => ({ ...base, sampledAt: new Date(at).toISOString() });
    recordHealthSample(sample(now), dir); recordHealthSample(sample(now + 6 * 60_000), dir);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.readdirSync(dir).some(name => /^health-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))).toBe(true);
  });
});
