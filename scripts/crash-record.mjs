/** Dependency-free host crash journal shared by the watchdog and updater. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { scrubText as scrubReportText } from './crash-report.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const MAX_LINES = 50;
const MAX_LINE_CHARS = 500;
const MAX_TAIL_CHARS = 12_000;
const RETENTION_DAYS = 90;

const patterns = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [scrubbed]'],
  [/\b(cookie|set-cookie|authorization)\s*[:=]\s*[^\n]*/gi, '$1: [scrubbed]'],
  [/\bpb_auth=[^;\s]+/gi, 'pb_auth=[scrubbed]'],
  [/([?&][^\s?&=]+=)[^\s&]+/g, '$1[scrubbed]'],
  [/\b[0-9a-f]{32,}\b/gi, '[scrubbed]'],
  [/\bGOCSPX-[A-Za-z0-9_-]+/g, '[scrubbed]'],
  [/\bya29\.[A-Za-z0-9._-]+/g, '[scrubbed]'],
  [/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email]'],
  [/\/(?:Users|home)\/[^/\s]+/g, '/[user]'],
  [/https?:\/\/[^\s]+/gi, '[url]'],
];
export function scrubText(text) {
  return scrubReportText(String(text ?? '')).split('\n').map(line => patterns.reduce((s, [re, replacement]) => s.replace(re, replacement), line)).join('\n');
}
export function boundedTail(text, maxLines = MAX_LINES) {
  return String(text ?? '').slice(-MAX_TAIL_CHARS).split(/\r?\n/).filter(Boolean).slice(-Math.min(MAX_LINES, Math.max(1, maxLines))).map(line => scrubText(line).slice(0, MAX_LINE_CHARS));
}
export function readTail(file, maxLines = MAX_LINES) {
  try {
    const fd = fs.openSync(file, 'r');
    try { const size = fs.fstatSync(fd).size, length = Math.min(size, 256 * 1024), buffer = Buffer.alloc(length); fs.readSync(fd, buffer, 0, length, size - length); return boundedTail(buffer.toString('utf8'), maxLines); }
    finally { fs.closeSync(fd); }
  } catch { return []; }
}
function cleanRetention(dir, now) {
  const cutoff = now - RETENTION_DAYS * 86400_000;
  try { for (const name of fs.readdirSync(dir)) { const m = /^crashes-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name); if (m && Date.parse(`${m[1]}T00:00:00Z`) < cutoff) fs.rmSync(path.join(dir, name), { force: true }); } } catch { /* best effort */ }
}
export function safeParseCrashLines(text) {
  const rows = [];
  for (const line of String(text).split('\n')) { try { const row = JSON.parse(line); if (row?.schemaVersion === 1 && typeof row.id === 'string' && typeof row.incidentId === 'string' && typeof row.startedAt === 'string' && typeof row.service === 'string' && Array.isArray(row.lastLogLines)) rows.push(row); } catch { /* Ignore truncated or corrupt lines. */ } }
  return rows;
}
/** Append a bounded event. Returns the safe record, or null on any I/O error. */
export function writeCrashEvent(input, { logDir = process.env.EMBER_LOG_DIR || path.join(ROOT, 'logs'), now = new Date() } = {}) {
  try {
    const at = now.toISOString();
    fs.mkdirSync(logDir, { recursive: true });
    cleanRetention(logDir, now.getTime());
    const service = ['next', 'pocketbase', 'update'].includes(input.service) ? input.service : 'unknown';
    const kind = ['process_exit', 'failed_update', 'give_up', 'recovery'].includes(input.kind) ? input.kind : 'process_exit';
    const groupingKey = String(input.groupingKey || `${service}:${String(input.status || 'unknown').slice(0, 80)}`).slice(0, 160);
    const stateFile = path.join(logDir, `.crash-open-${service}.json`);
    let state = null;
    try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* new incident */ }
    let incidentId = input.incidentId;
    if (!incidentId && kind === 'process_exit' && state?.groupingKey === groupingKey && now.getTime() - Date.parse(state.lastSeenAt) < 30 * 60_000) incidentId = state.incidentId;
    if (!incidentId) incidentId = crypto.randomUUID();
    const repeats = kind === 'process_exit' && state?.incidentId === incidentId ? (state.repeatCount || 0) + 1 : (kind === 'process_exit' ? 1 : (state?.incidentId === incidentId ? state.repeatCount : 1));
    const record = {
      schemaVersion: 1, id: crypto.randomUUID(), incidentId, groupingKey, occurredAt: at,
      startedAt: state?.incidentId === incidentId ? state.startedAt : at,
      endedAt: ['recovery', 'give_up', 'failed_update'].includes(kind) ? at : null,
      kind, severity: kind === 'process_exit' || kind === 'failed_update' ? 'error' : 'warning', service,
      status: scrubText(String(input.status || kind)).slice(0, 120), message: scrubText(String(input.message || kind)).slice(0, 500),
      restartAttempt: Number.isFinite(input.restartAttempt) ? input.restartAttempt : null, repeatCount: repeats,
      recovered: kind === 'recovery' ? true : (kind === 'give_up' ? false : null), rollbackOutcome: scrubText(String(input.rollbackOutcome || '')).slice(0, 120) || null,
      detectionSource: 'watchdog', confidence: input.confidence === 'confirmed_oom' || /OOM kill confirmed/.test(String(input.status || '')) ? 'confirmed_oom' : 'observed',
      lastLogLines: boundedTail(Array.isArray(input.lastLogLines) ? input.lastLogLines.join('\n') : input.lastLogLines),
    };
    const file = path.join(logDir, `crashes-${at.slice(0, 10)}.jsonl`);
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    if (kind === 'recovery' || kind === 'failed_update') fs.rmSync(stateFile, { force: true });
    else {
      const temporary = `${stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({ incidentId, groupingKey, startedAt: record.startedAt, lastSeenAt: at, repeatCount: repeats }), { mode: 0o600 });
      fs.renameSync(temporary, stateFile);
    }
    return record;
  } catch { return null; }
}

function direct() { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } }
if (direct()) {
  try { const [service, kind, status, logFile, attempt, rollbackOutcome, incidentId] = process.argv.slice(2); const record = writeCrashEvent({ service, kind, status, restartAttempt: Number(attempt), rollbackOutcome, incidentId, groupingKey: `${service}:${status}`, lastLogLines: logFile ? readTail(logFile).join('\n') : '' }); if (record) process.stdout.write(record.incidentId); } catch { /* Fail open. */ }
}
