import type { NextRequest } from 'next/server';
import { ForbiddenError, forbiddenResponse, requireAdmin, UnauthorizedError, unauthorizedResponse } from '@/lib/auth';
import { fromError } from '@/lib/upsertTrack';
import { withRequestLog } from '@/lib/logger/withRequestLog';
import { buildAdminHealthPayload } from '@/lib/health/sampler';
import { boundedPayload } from '@/lib/health/publicPayload';
import type { HealthRange, PublicCrashRecord } from '@/lib/health/publicPayload';
import fs from 'node:fs';
import path from 'node:path';
import { safeParseCrashLines, scrubText } from '../../../../../../scripts/crash-record.mjs';

function readCrashHistory(service: string, kind: string): PublicCrashRecord[] {
  const candidates = [process.env.EMBER_LOG_DIR, path.resolve(process.cwd(), 'logs'), path.resolve(process.cwd(), '../../logs')].filter(Boolean) as string[];
  const dir = candidates.find(candidate => { try { return fs.statSync(candidate).isDirectory(); } catch { return false; } }) || candidates[0];
  let files: string[] = [];
  try { files = fs.readdirSync(dir).filter(name => /^crashes-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort().reverse().slice(0, 90); } catch { return []; }
  const records: PublicCrashRecord[] = [];
  for (const file of files) {
    try {
      const text = fs.readFileSync(path.join(dir, file), 'utf8').slice(-2_000_000);
      for (const row of safeParseCrashLines(text)) {
        if (service !== 'all' && row.service !== service) continue;
        if (kind !== 'all' && row.kind !== kind) continue;
        records.push({ id: row.id, incidentId: row.incidentId, startedAt: row.startedAt, occurredAt: row.occurredAt, endedAt: row.endedAt, service: row.service, kind: row.kind, severity: row.severity, status: scrubText(row.status).slice(0, 120), message: scrubText(row.message).slice(0, 500), repeatCount: row.repeatCount, restartAttempt: row.restartAttempt, recovered: row.recovered, confidence: row.confidence, lastLogLines: row.lastLogLines.slice(-50).map(line => scrubText(line).slice(0, 500)) });
      }
    } catch { /* corrupt or unavailable daily file */ }
  }
  const incidents = new Map<string, PublicCrashRecord>();
  for (const row of records.sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))) {
    const previous = incidents.get(row.incidentId);
    if (!previous) { incidents.set(row.incidentId, row); continue; }
    incidents.set(row.incidentId, {
      ...row,
      startedAt: previous.startedAt,
      repeatCount: Math.max(previous.repeatCount, row.repeatCount),
      recovered: row.kind === 'recovery' ? true : row.kind === 'give_up' ? false : previous.recovered,
      endedAt: row.endedAt || previous.endedAt,
      lastLogLines: row.kind === 'recovery' ? previous.lastLogLines : row.lastLogLines,
    });
  }
  return [...incidents.values()].sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt)).slice(0, 200);
}
export const GET = withRequestLog('admin/health', async (request: NextRequest) => {
  try {
    await requireAdmin();
    const requested = new URL(request.url).searchParams.get('range') ?? '24h';
    const ranges: HealthRange[] = ['1h', '6h', '24h', '7d'];
    const range: HealthRange = ranges.includes(requested as HealthRange) ? requested as HealthRange : '24h';
    const payload = boundedPayload(buildAdminHealthPayload({ maxHistory: 1000 }), range);
    const params = new URL(request.url).searchParams;
    const service = ['next', 'pocketbase', 'update'].includes(params.get('service') || '') ? params.get('service')! : 'all';
    const kind = ['process_exit', 'failed_update', 'give_up', 'recovery'].includes(params.get('kind') || '') ? params.get('kind')! : 'all';
    return Response.json({ ...payload, crashes: readCrashHistory(service, kind) });
  } catch (e) {
    if (e instanceof UnauthorizedError) return unauthorizedResponse();
    if (e instanceof ForbiddenError) return forbiddenResponse();
    return fromError(e);
  }
});
