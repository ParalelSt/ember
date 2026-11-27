import fs from 'node:fs';
import path from 'node:path';
import { collectHealth, startEventLoopMonitor } from './collector';
import type { AdminHealthPayload, HealthAggregate, HealthSample } from './types';

const TICK_MS = 30_000, WINDOW_MS = 5 * 60_000, RETENTION_DAYS = 7, FILE_CAP = 8 * 1024 * 1024, RING_CAP = 240;
/** One shared state for the whole server process. Next.js loads
 *  instrumentation and each route as separate module copies, so state kept in
 *  module variables would never reach the admin route. */
interface SamplerState { ring: HealthSample[]; timer: ReturnType<typeof setInterval> | null; windowSamples: HealthSample[]; activeLogDir: string | null }
const STATE_KEY = '__emberHealthSampler';
const st = ((globalThis as Record<string, unknown>)[STATE_KEY] ??= { ring: [], timer: null, windowSamples: [], activeLogDir: null }) as SamplerState;
const isoDay = (date: Date) => date.toISOString().slice(0, 10);
export function safeParseHealthLines(text: string): HealthAggregate[] {
  const parsed: HealthAggregate[] = [];
  for (const line of text.split('\n')) { if (!line.trim()) continue; try { const x = JSON.parse(line); if (x?.schemaVersion === 1 && typeof x.from === 'string' && typeof x.to === 'string' && x.values && typeof x.values === 'object') parsed.push(x); } catch { /* Ignore a torn or corrupt line. */ } }
  return parsed;
}
function flatten(sample: HealthSample): Record<string, number> {
  const out: Record<string, number> = {};
  const sum: Record<string, number> = {};
  for (const p of sample.processes) if (p.rssBytes !== null) { const key = p.role === 'python' ? 'python' : p.role; sum[key] = (sum[key] ?? 0) + p.rssBytes; }
  for (const [k,v] of Object.entries(sum)) out[`process.${k}.rssBytes`] = v;
  for (const p of sample.processes) if (p.cpuPercent !== null) out[`process.${p.role}.cpuPercent`] = p.cpuPercent;
  out['node.heapUsedBytes'] = sample.node.heapUsedBytes;
  if (sample.cgroup.memoryCurrentBytes !== null) out['cgroup.memoryCurrentBytes'] = sample.cgroup.memoryCurrentBytes;
  return out;
}
export function aggregateHealth(samples: HealthSample[]): HealthAggregate | null {
  if (!samples.length) return null;
  const values: HealthAggregate['values'] = {}, keys = new Set(samples.flatMap(s => Object.keys(flatten(s))));
  for (const key of keys) { const nums = samples.map(s => flatten(s)[key]).filter(Number.isFinite); if (!nums.length) continue; values[key] = { min: Math.min(...nums), max: Math.max(...nums), avg: nums.reduce((a,b) => a+b, 0) / nums.length, last: nums[nums.length - 1] }; }
  return { schemaVersion: 1, from: samples[0].sampledAt, to: samples[samples.length-1].sampledAt, samples: samples.length, values };
}
function persist(logDir: string, agg: HealthAggregate): void {
  try {
    fs.mkdirSync(logDir, { recursive: true }); const today = isoDay(new Date(agg.to)); const file = path.join(logDir, `health-${today}.jsonl`);
    try { if (fs.statSync(file).size >= FILE_CAP) return; } catch { /* create below */ }
    fs.appendFileSync(file, `${JSON.stringify(agg)}\n`, { encoding: 'utf8', mode: 0o600 });
    const cutoff = Date.now() - RETENTION_DAYS * 86400_000;
    for (const name of fs.readdirSync(logDir)) { const m = /^health-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name); if (m && Date.parse(`${m[1]}T00:00:00Z`) < cutoff) { try { fs.unlinkSync(path.join(logDir, name)); } catch { /* best effort */ } } }
  } catch { /* Health persistence must never affect the app. */ }
}
export function recordHealthSample(sample: HealthSample, logDir: string): void {
  try {
    st.activeLogDir = logDir; st.ring.push(sample); if (st.ring.length > RING_CAP) st.ring = st.ring.slice(-RING_CAP);
    st.windowSamples.push(sample);
    const start = Date.parse(st.windowSamples[0].sampledAt), end = Date.parse(sample.sampledAt);
    if (end - start >= WINDOW_MS) { const agg = aggregateHealth(st.windowSamples); if (agg) persist(logDir, agg); st.windowSamples = [sample]; }
  } catch { /* fail open */ }
}
export function startHealthSampler(logDir: string): void {
  try { if (st.timer) return; st.activeLogDir = logDir; startEventLoopMonitor(); const tick = () => { try { recordHealthSample(collectHealth(), logDir); } catch { /* fail open */ } }; tick(); st.timer = setInterval(tick, TICK_MS); st.timer.unref?.(); } catch { /* fail open */ }
}
export function stopHealthSampler(): void { if (st.timer) clearInterval(st.timer); st.timer = null; }
function readHistory(dir: string, maxRecords: number): HealthAggregate[] {
  try {
    const files = fs.readdirSync(dir).filter(n => /^health-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)).sort().slice(-7); const all: HealthAggregate[] = [];
    for (const file of files) { const text = fs.readFileSync(path.join(dir, file), 'utf8').slice(-FILE_CAP); all.push(...safeParseHealthLines(text)); }
    return all.slice(-Math.max(0, Math.min(maxRecords, 1000)));
  } catch { return []; }
}
export function buildAdminHealthPayload(options: { logDir?: string; maxHistory?: number } = {}): AdminHealthPayload {
  try { const current = st.ring[st.ring.length - 1] ?? null, dir = options.logDir ?? st.activeLogDir; const history = dir ? readHistory(dir, options.maxHistory ?? 288) : []; return { current, history, historyTruncated: history.length >= (options.maxHistory ?? 288) }; }
  catch { return { current: st.ring[st.ring.length - 1] ?? null, history: [], historyTruncated: false }; }
}
