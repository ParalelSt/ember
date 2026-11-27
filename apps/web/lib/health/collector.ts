import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import v8 from 'node:v8';
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import type { FolderHealth, HealthProcess, HealthSample } from './types';

const ROOT = path.resolve(process.cwd(), '..', '..');
const read = (p: string) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const bytes = (n: string) => Number.isFinite(Number(n)) ? Number(n) : null;
const procCpu = new Map<number, { ticks: number; at: number }>();
let loop: IntervalHistogram | null = null;
export function startEventLoopMonitor(): void { if (!loop) { loop = monitorEventLoopDelay({ resolution: 20 }); loop.enable(); } }
const unavailableFolders = (): FolderHealth[] => ['music', 'pb_data', 'logs', 'next', 'node_modules', 'backups'].map(key => ({ key, sizeBytes: null, refreshedAt: null, growthBytesPerDay: null, daysUntilFull: null, estimate: 'unavailable', volumeFreeBytes: null, volumeTotalBytes: null }));
function statField(stat: string, index: number): number | null { const tail = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/); return bytes(tail[index - 3] ?? ''); }
function processInfo(pid: number, role: HealthProcess['role'], procRoot: string, now: number): HealthProcess | null {
  const stat = read(path.join(procRoot, String(pid), 'stat')); if (!stat) return null;
  const rssPages = statField(stat, 24), ticks = statField(stat, 14), startedTicks = statField(stat, 22);
  const hz = 100, prev = procCpu.get(pid), cpuIntervalMs = prev ? now - prev.at : null;
  procCpu.set(pid, { ticks: (statField(stat, 14) ?? 0) + (statField(stat, 15) ?? 0), at: now });
  const totalTicks = (statField(stat, 14) ?? 0) + (statField(stat, 15) ?? 0);
  const uptimeSeconds = bytes(read(path.join(procRoot, 'uptime'))?.split(/\s+/)[0] ?? '');
  const elapsed = startedTicks === null || uptimeSeconds === null ? null : Math.max(0, uptimeSeconds - (startedTicks / hz));
  let fdCount: number | null = null;
  try { fdCount = fs.readdirSync(path.join(procRoot, String(pid), 'fd')).length; } catch { /* Process exited or permissions. */ }
  return { pid, role, rssBytes: rssPages === null ? null : rssPages * 4096, cpuPercent: prev && cpuIntervalMs ? Math.max(0, ((totalTicks - prev.ticks) / hz) / (cpuIntervalMs / 1000) * 100) : null, cpuIntervalMs, fdCount, startedAt: elapsed === null ? null : new Date(Date.now() - elapsed * 1000).toISOString(), uptimeSeconds: elapsed };
}

// Resolves existing configured paths, counts without following symlinks, and caches scans for 30 minutes.
type FolderCache = { size: number; at: number; samples: { at: number; size: number }[] };
const folderCache = new Map<string, FolderCache>();
function folderPaths(root: string): [string, string][] { return [
  ['music', process.env.MUSIC_DIR ?? path.join(root, 'my_music')], ['pb_data', process.env.EMBER_PB_DATA_DIR ?? path.join(root, 'pocketbase/pb_data')],
  ['logs', path.join(root, 'logs')], ['next', path.join(root, 'apps/web/.next')], ['node_modules', path.join(root, 'node_modules')], ['backups', process.env.EMBER_BACKUP_DIR ?? path.join(root, 'backups')],
]; }
function treeSize(dir: string, base: string, limit = 100000): number {
  let total = 0, seen = 0; const stack = [dir];
  while (stack.length && seen < limit) { const cur = stack.pop()!; let entries: fs.Dirent[]; try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) { if (++seen > limit) break; const full = path.join(cur, ent.name); try { const st = fs.lstatSync(full); if (st.isSymbolicLink()) continue; if (st.isDirectory()) stack.push(full); else if (st.isFile()) total += st.size; } catch { /* Concurrent deletion. */ } }
  } return total;
}
function folders(root: string, now: number, free: number | null, total: number | null): FolderHealth[] {
  const result: FolderHealth[] = [], realPaths = new Set<string>();
  for (const [key, configured] of folderPaths(root)) {
    try {
      if (!fs.existsSync(configured)) { result.push({ key, sizeBytes: null, refreshedAt: null, growthBytesPerDay: null, daysUntilFull: null, estimate: 'unavailable', volumeFreeBytes: null, volumeTotalBytes: null }); continue; }
      const real = fs.realpathSync(configured); if (realPaths.has(real) || [...realPaths].some(parent => real.startsWith(parent + path.sep))) continue; realPaths.add(real);
      const cache = folderCache.get(real); let next = cache;
      if (!cache || now - cache.at >= 30 * 60_000) { const size = treeSize(real, real); const samples = [...(cache?.samples ?? []), { at: now, size }].filter(s => now - s.at <= 7 * 86400_000); next = { size, at: now, samples }; folderCache.set(real, next); }
      const first = next!.samples[0], daysElapsed = first ? (now - first.at) / 86400_000 : 0, growth = first && daysElapsed >= 1 ? (next!.size - first.size) / daysElapsed : null;
      const estimate = growth && growth > 0 && free !== null ? 'available' : 'insufficient history';
      result.push({ key, sizeBytes: next!.size, refreshedAt: new Date(next!.at).toISOString(), growthBytesPerDay: growth, daysUntilFull: estimate === 'available' ? Math.max(0, free! / growth!) : null, estimate, volumeFreeBytes: free, volumeTotalBytes: total });
    } catch { result.push({ key, sizeBytes: null, refreshedAt: null, growthBytesPerDay: null, daysUntilFull: null, estimate: 'unavailable', volumeFreeBytes: null, volumeTotalBytes: null }); }
  } return result;
}

export type CollectOptions = { procRoot?: string; cgroupRoot?: string; root?: string; now?: number; platform?: string; nodePid?: number };
export function collectHealth(options: CollectOptions = {}): HealthSample {
  try { return collect(options); } catch { return fallback(options.platform ?? process.platform); }
}
function collect(o: CollectOptions): HealthSample {
  const now = o.now ?? Date.now(), platform = o.platform ?? process.platform, node = process.memoryUsage(), heapLimit = v8.getHeapStatistics().heap_size_limit;
  if (platform !== 'linux') return fallback(platform, node, heapLimit);
  const procRoot = o.procRoot ?? '/proc', cgRoot = o.cgroupRoot ?? '/sys/fs/cgroup', root = o.root ?? ROOT;
  const mem = read(path.join(procRoot, 'meminfo')) ?? '';
  const memVal = (key: string) => { const m = new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(mem); return m ? Number(m[1]) * 1024 : null; };
  const loadLine = read(path.join(procRoot, 'loadavg'))?.trim().split(/\s+/).slice(0, 3).map(Number) ?? null;
  let cgPath: string | null = null;
  const membership = read(path.join(procRoot, String(o.nodePid ?? process.pid), 'cgroup')) ?? '';
  const cgLine = membership.split('\n').find(line => line.startsWith('0::'));
  if (cgLine) cgPath = cgLine.slice(3);
  const cgDir = path.resolve(cgRoot, `.${cgPath ?? ''}`); const cgAllowed = cgDir === path.resolve(cgRoot) || cgDir.startsWith(path.resolve(cgRoot) + path.sep);
  const cgFile = (name: string) => cgAllowed ? read(path.join(cgDir, name))?.trim() ?? null : null;
  const rawLimit = cgFile('memory.max'), memoryLimit = rawLimit && rawLimit !== 'max' ? bytes(rawLimit) : null;
  const events = cgFile('memory.events'); const eventMap: Record<string, number> | null = events ? Object.fromEntries(events.split('\n').map(x => x.split(/\s+/)).filter(x => x.length === 2).map(([k,v]) => [k, Number(v)])) : null;
  const cpuQuota = cgFile('cpu.max');
  const pbPidText = read(path.join(root, 'logs/pocketbase.pid'))?.trim() ?? ''; const pbPid = /^\d+$/.test(pbPidText) ? Number(pbPidText) : null;
  const pids = new Map<number, HealthProcess['role']>([[o.nodePid ?? process.pid, 'next']]); if (pbPid) pids.set(pbPid, 'pocketbase');
  // Walk PPid relationships and include only descendants whose executable identity looks like Python/yt-dlp.
  let changed = true; const pythonCandidates = new Set<number>();
  while (changed) { changed = false; let dirs: string[] = []; try { dirs = fs.readdirSync(procRoot).filter(d => /^\d+$/.test(d)); } catch { /* unavailable */ }
    for (const d of dirs) { const pid = Number(d); if (pids.has(pid)) continue; const status = read(path.join(procRoot, d, 'status')) ?? '', ppid = Number(/^PPid:\s+(\d+)/m.exec(status)?.[1]);
      if ([...pids.keys()].includes(ppid)) { const cmd = read(path.join(procRoot, d, 'comm'))?.trim().toLowerCase() ?? ''; if (cmd.includes('python') || cmd.includes('yt-dlp')) { pids.set(pid, 'python'); pythonCandidates.add(pid); changed = true; } }
    }
  }
  const processes = [...pids].map(([pid, role]) => processInfo(pid, role, procRoot, now)).filter((x): x is HealthProcess => !!x);
  let statfsFree: number | null = null, statfsTotal: number | null = null; try { const s = fs.statfsSync(root); statfsFree = Number(s.bavail) * Number(s.bsize); statfsTotal = Number(s.blocks) * Number(s.bsize); } catch { /* unsupported */ }
  const current = bytes(cgFile('memory.current') ?? '');
  const cpuLimited = !!cpuQuota && cpuQuota.split(/\s+/)[0] !== 'max';
  return { schemaVersion: 1, sampledAt: new Date(now).toISOString(), platform, processes, node: { rssBytes: node.rss, heapUsedBytes: node.heapUsed, heapTotalBytes: node.heapTotal, heapLimitBytes: heapLimit, externalBytes: node.external }, host: { memoryTotalBytes: memVal('MemTotal'), memoryAvailableBytes: memVal('MemAvailable'), swapTotalBytes: memVal('SwapTotal'), swapFreeBytes: memVal('SwapFree'), load: loadLine }, cgroup: { path: cgPath, memoryLimitBytes: memoryLimit, memoryCurrentBytes: current, memoryEvents: eventMap, cpuQuota, allocation: memoryLimit === null && !cpuLimited ? 'no app-specific limit detected' : 'explicit cgroup limit detected' }, eventLoopDelayP99Ms: loop ? Number(loop.percentile(99)) / 1e6 : null, folders: folders(root, now, statfsFree, statfsTotal) };
}
function fallback(platform: string, memory = process.memoryUsage(), heapLimit = v8.getHeapStatistics().heap_size_limit): HealthSample {
  return { schemaVersion: 1, sampledAt: new Date().toISOString(), platform, processes: [{ pid: process.pid, role: 'next', rssBytes: memory.rss, cpuPercent: null, cpuIntervalMs: null, fdCount: null, startedAt: null, uptimeSeconds: process.uptime() }], node: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, heapTotalBytes: memory.heapTotal, heapLimitBytes: heapLimit, externalBytes: memory.external }, host: { memoryTotalBytes: null, memoryAvailableBytes: null, swapTotalBytes: null, swapFreeBytes: null, load: null }, cgroup: { path: null, memoryLimitBytes: null, memoryCurrentBytes: null, memoryEvents: null, cpuQuota: null, allocation: 'unavailable on this platform' }, eventLoopDelayP99Ms: loop ? Number(loop.percentile(99)) / 1e6 : null, folders: unavailableFolders() };
}
