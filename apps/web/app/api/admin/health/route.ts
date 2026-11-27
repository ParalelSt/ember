import type { NextRequest } from 'next/server';
import { ForbiddenError, forbiddenResponse, requireAdmin, UnauthorizedError, unauthorizedResponse } from '@/lib/auth';
import { fromError } from '@/lib/upsertTrack';
import { withRequestLog } from '@/lib/logger/withRequestLog';
import { buildAdminHealthPayload } from '@/lib/health/sampler';
import type { AdminHealthPayload, HealthAggregate, HealthSample } from '@/lib/health/types';

const RANGES = { '1h': 60 * 60_000, '6h': 6 * 60 * 60_000, '24h': 24 * 60 * 60_000, '7d': 7 * 24 * 60 * 60_000 } as const;
export type HealthRange = keyof typeof RANGES;

/** Explicit response allowlist: host paths, PIDs and other collector internals stay private. */
export type PublicHealthSample = Omit<HealthSample, 'processes' | 'cgroup'> & {
  processes: Omit<HealthSample['processes'][number], 'pid'>[];
  cgroup: Omit<HealthSample['cgroup'], 'path'>;
};
export type PublicAdminHealthPayload = { range: HealthRange; current: PublicHealthSample | null; history: HealthAggregate[]; historyTruncated: boolean };
export function publicHealthSample(sample: HealthSample | null): PublicHealthSample | null {
  if (!sample) return null;
  return {
    schemaVersion: 1, sampledAt: sample.sampledAt, platform: sample.platform,
    processes: sample.processes.slice(0, 20).map(({ pid: _pid, ...process }) => process),
    node: sample.node, host: sample.host,
    cgroup: { memoryLimitBytes: sample.cgroup.memoryLimitBytes, memoryCurrentBytes: sample.cgroup.memoryCurrentBytes, memoryEvents: sample.cgroup.memoryEvents, cpuQuota: sample.cgroup.cpuQuota, allocation: sample.cgroup.allocation },
    eventLoopDelayP99Ms: sample.eventLoopDelayP99Ms,
    folders: sample.folders.slice(0, 6).map(folder => ({ ...folder })),
  };
}

export function boundedPayload(payload: AdminHealthPayload, range: HealthRange): PublicAdminHealthPayload {
  const cutoff = Date.now() - RANGES[range];
  const history: HealthAggregate[] = payload.history.filter(x => Date.parse(x.to) >= cutoff).slice(-1000);
  return { range, current: publicHealthSample(payload.current), history, historyTruncated: payload.historyTruncated };
}

export const GET = withRequestLog('admin/health', async (request: NextRequest) => {
  try {
    await requireAdmin();
    const requested = new URL(request.url).searchParams.get('range') ?? '24h';
    const range: HealthRange = requested in RANGES ? requested as HealthRange : '24h';
    return Response.json(boundedPayload(buildAdminHealthPayload({ maxHistory: 1000 }), range));
  } catch (e) {
    if (e instanceof UnauthorizedError) return unauthorizedResponse();
    if (e instanceof ForbiddenError) return forbiddenResponse();
    return fromError(e);
  }
});
