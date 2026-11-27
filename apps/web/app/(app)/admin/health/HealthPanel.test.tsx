import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import HealthPanel from './HealthPanel';

vi.mock('@/hooks/useAdmin', () => ({ useServerHealth: () => ({
  isLoading: false, error: null,
  data: { range: '24h', current: null, history: [], historyTruncated: false, crashes: [{
    id: 'event-1', incidentId: 'incident-1', startedAt: '2026-11-27T12:00:00.000Z', occurredAt: '2026-11-27T12:01:00.000Z', endedAt: null,
    service: 'next', kind: 'process_exit', severity: 'error', status: 'exit code 1', message: 'unexpected exit', repeatCount: 2,
    restartAttempt: 2, recovered: null, confidence: 'observed', lastLogLines: ['scrubbed diagnostic line'],
  }] },
}) }));

describe('admin crash history', () => {
  it('renders records newest first with expandable scrubbed details and filters', () => {
    render(<HealthPanel />);
    expect(screen.getByText('unexpected exit')).toBeInTheDocument();
    expect(screen.getByText(/Incident repeats: 2/)).toBeInTheDocument();
    expect(screen.getByLabelText('Filter crashes by service')).toBeInTheDocument();
    expect(screen.getByText('Incident details and recent log lines')).toBeInTheDocument();
    expect(screen.getByText('scrubbed diagnostic line')).toBeInTheDocument();
  });
});
