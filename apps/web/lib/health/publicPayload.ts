import type { AdminHealthPayload, HealthAggregate, HealthSample } from './types';

const RANGES = { '1h': 60 * 60_000, '6h': 6 * 60 * 60_000, '24h': 24 * 60 * 60_000, '7d': 7 * 24 * 60 * 60_000 } as const;
export type HealthRange = keyof typeof RANGES;

/** Explicit response allowlist: host paths, PIDs and other collector internals stay private. */
export type PublicHealthSample = Omit<HealthSample, 'processes' | 'cgroup'> & {
  processes: Omit<HealthSample['processes'][number], 'pid'>[];
  cgroup: Omit<HealthSample['cgroup'], 'path'>;
};
export type PublicCrashRecord = { id: string; incidentId: string; startedAt: string; occurredAt: string; endedAt: string | null; service: string; kind: string; severity: string; status: string; message: string; repeatCount: number; restartAttempt: number | null; recovered: boolean | null; confidence: string; lastLogLines: string[] };
export type PublicAdminHealthPayload = { range: HealthRange; current: PublicHealthSample | null; history: HealthAggregate[]; historyTruncated: boolean; crashes: PublicCrashRecord[] };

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

export function boundedPayload(payload: AdminHealthPayload, range: HealthRange): Omit<PublicAdminHealthPayload, 'crashes'> {
  const cutoff = Date.now() - RANGES[range];
  const history: HealthAggregate[] = payload.history.filter(x => Date.parse(x.to) >= cutoff).slice(-1000);
  return { range, current: publicHealthSample(payload.current), history, historyTruncated: payload.historyTruncated };
}
