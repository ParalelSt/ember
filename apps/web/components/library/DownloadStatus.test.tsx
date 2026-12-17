import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { cancelDownload } from '@/lib/offline';
import { DownloadStatus } from './DownloadStatus';

vi.mock('next/navigation', () => ({ usePathname: () => '/library' }));
vi.mock('@/lib/offline', () => ({ cancelDownload: vi.fn() }));

beforeEach(() => {
  vi.useFakeTimers();
  useOfflineStore.setState({ pins: [], inFlight: { a: { current: 2, total: 5, trackTitle: '' } } });
});
afterEach(() => { vi.useRealTimers(); });

it('combines progress and stops every active download without showing a result', () => {
  useOfflineStore.getState().beginDownload('b', 3);
  render(<DownloadStatus />);
  expect(screen.getByText('2 of 8')).toBeVisible();
  expect(screen.queryByText('Stop')).toBeNull();
  fireEvent.click(screen.getByText('Downloading · 25%'));
  fireEvent.click(screen.getByText('Stop'));
  expect(cancelDownload).toHaveBeenCalledWith('a');
  expect(cancelDownload).toHaveBeenCalledWith('b');
  act(() => useOfflineStore.setState({ inFlight: {} }));
  expect(screen.queryByRole('button')).toBeNull();
});

it('dismisses the browser result after six seconds', () => {
  render(<DownloadStatus />);
  act(() => useOfflineStore.getState().finishDownload('a', 100));
  act(() => vi.advanceTimersByTime(5999));
  expect(screen.getByText('Download finished')).toBeVisible();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.queryByRole('button')).toBeNull();
});

it.each([[5, 0, 'Saved 5 songs for offline'], [4, 1, '4 saved, 1 failed']] as const)(
  'reports %s saved and %s failed until tapped', (done, failed, label) => {
    render(<DownloadStatus />);
    act(() => useOfflineStore.setState({
      inFlight: {},
      pins: [{ id: 'a', name: 'A', done, failed, total: 5, downloading: false, trackIds: [] }],
    }));
    fireEvent.click(screen.getByText(label));
    expect(screen.queryByRole('button')).toBeNull();
  },
);
