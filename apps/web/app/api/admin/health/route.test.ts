// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HealthSample } from '@/lib/health/types';

const state = vi.hoisted(() => ({ role: 'admin' as 'admin' | 'member' | 'anon', payload: null as unknown }));
vi.mock('@/lib/auth', () => {
  class UnauthorizedError extends Error {}
  class ForbiddenError extends Error {}
  return { UnauthorizedError, ForbiddenError, requireAdmin: async () => { if (state.role === 'anon') throw new UnauthorizedError(); if (state.role === 'member') throw new ForbiddenError(); }, unauthorizedResponse: () => Response.json({}, { status: 401 }), forbiddenResponse: () => Response.json({}, { status: 403 }) };
});
vi.mock('@/lib/health/sampler', () => ({ buildAdminHealthPayload: () => state.payload }));
vi.mock('@/lib/logger/withRequestLog', () => ({ withRequestLog: (_name: string, fn: unknown) => fn }));
vi.mock('@/lib/upsertTrack', () => ({ fromError: () => Response.json({}, { status: 500 }) }));
const { GET } = await import('./route');
const get = (qs = '') => GET(new Request(`http://localhost/api/admin/health${qs}`) as never, undefined as never);
const sample: HealthSample = { schemaVersion: 1, sampledAt: new Date().toISOString(), platform: 'linux', processes: [{ pid: 123, role: 'next', rssBytes: 9, cpuPercent: 2, cpuIntervalMs: 30000, fdCount: 4, startedAt: null, uptimeSeconds: 10 }], node: { rssBytes: 9, heapUsedBytes: 2, heapTotalBytes: 3, heapLimitBytes: 4, externalBytes: 0 }, host: { memoryTotalBytes: 10, memoryAvailableBytes: 5, swapTotalBytes: 0, swapFreeBytes: 0, load: [0, 0, 0] }, cgroup: { path: '/home/private/name', memoryLimitBytes: null, memoryCurrentBytes: null, memoryEvents: null, cpuQuota: null, allocation: 'no app-specific limit detected' }, eventLoopDelayP99Ms: 1, folders: [] };
beforeEach(() => { state.role = 'admin'; state.payload = { current: sample, history: [], historyTruncated: false }; });
describe('GET /api/admin/health', () => {
  it('requires admin', async () => { state.role = 'member'; expect((await get()).status).toBe(403); state.role = 'anon'; expect((await get()).status).toBe(401); });
  it('returns sanitized sample fields and bounded history for the selected range', async () => { state.payload = { current: sample, history: [{ schemaVersion: 1, from: new Date(Date.now() - 2 * 3600_000).toISOString(), to: new Date(Date.now() - 2 * 3600_000).toISOString(), samples: 1, values: {} }, { schemaVersion: 1, from: new Date(Date.now() - 10 * 60_000).toISOString(), to: new Date(Date.now() - 10 * 60_000).toISOString(), samples: 1, values: {} }], historyTruncated: false }; const body = await (await get('?range=1h')).json(); expect(body.range).toBe('1h'); expect(body.history).toHaveLength(1); expect(body.current.processes[0]).not.toHaveProperty('pid'); expect(JSON.stringify(body)).not.toContain('/home/private/name'); expect(body.current).toHaveProperty('node'); });
  it('defaults invalid ranges to 24h and accepts supported range', async () => { expect((await (await get()).json()).range).toBe('24h'); expect((await (await get('?range=7d')).json()).range).toBe('7d'); });
});
