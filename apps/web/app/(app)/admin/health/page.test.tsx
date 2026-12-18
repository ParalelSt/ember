// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { PublicAdminHealthPayload } from '@/lib/health/publicPayload';

vi.mock('@/hooks/useAdmin', () => ({ useServerHealth: () => ({ data: (globalThis as { healthTestPayload?: PublicAdminHealthPayload }).healthTestPayload, isLoading: false, error: null }) }));
import HealthPanel from './HealthPanel';

const base = { schemaVersion: 1 as const, sampledAt: '2026-11-27T10:00:00Z', platform: 'darwin', processes: [{ role: 'next' as const, rssBytes: 100, cpuPercent: null, cpuIntervalMs: null, fdCount: null, startedAt: null, uptimeSeconds: 30 }], node: { rssBytes: 100, heapUsedBytes: 20, heapTotalBytes: 40, heapLimitBytes: 60, externalBytes: 1 }, host: { memoryTotalBytes: null, memoryAvailableBytes: null, swapTotalBytes: null, swapFreeBytes: null, load: null }, cgroup: { memoryLimitBytes: null, memoryCurrentBytes: null, memoryEvents: null, cpuQuota: null, allocation: 'unavailable on this platform' }, eventLoopDelayP99Ms: null, folders: [] };
describe('Server health page', () => {
  it('renders available and unavailable states with empty crash history', () => { (globalThis as { healthTestPayload?: PublicAdminHealthPayload }).healthTestPayload = { range: '24h', current: base, history: [], historyTruncated: false, crashes: [] }; render(<HealthPanel />); expect(screen.getByText('Ember web server')).toBeTruthy(); expect(screen.getAllByText('Unavailable on this system').length).toBeGreaterThan(0); expect(screen.getByText('No crash records found.')).toBeTruthy(); });
  it('has a navigation section entry', async () => { const { ADMIN_SECTIONS } = await import('@/components/admin/sections'); expect(ADMIN_SECTIONS.find(s => s.id === 'health')).toMatchObject({ href: '/admin/health', label: 'Server health' }); });
});
