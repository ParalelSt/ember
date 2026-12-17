import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { DownloadProgress } from './DownloadProgress';
import { LikedOfflineCard } from './LikedOfflineCard';

const actions = { onDownload: vi.fn(), onUpdate: vi.fn(), onCancel: vi.fn(), onRemove: vi.fn() };

it('shows running counts and stops the download', () => {
  render(<DownloadProgress {...actions} state="downloading" progress={{ current: 2, total: 5 }} />);
  expect(screen.getByTestId('download-progress')).toHaveTextContent('Downloading for offline, 2 of 5 · You can leave this page, it keeps going.');
  fireEvent.click(screen.getByText('Stop'));
  expect(actions.onCancel).toHaveBeenCalledOnce();
});

it('shows only a session result and allows dismissal', () => {
  const props = { ...actions, state: 'downloaded' as const };
  const { rerender } = render(<DownloadProgress {...props} />);
  expect(screen.queryByTestId('download-summary')).toBeNull();
  rerender(<DownloadProgress {...props} summary={{ saved: 4, failed: 1 }} />);
  expect(screen.getByTestId('download-summary')).toHaveTextContent('Download finished4 saved1 failed');
  fireEvent.click(screen.getByLabelText('Dismiss'));
  expect(screen.queryByTestId('download-summary')).toBeNull();
});

it('offers the shared download action only for nonempty idle likes', () => {
  const card = (state: 'idle' | 'downloading' | 'downloaded' | 'stale', count = 3) =>
    <LikedOfflineCard download={{ ...actions, state }} count={count} />;
  const { rerender } = render(card('idle'));
  expect(screen.getByTestId('liked-offline-card')).toHaveTextContent('Take your liked songs offline3 songs');
  fireEvent.click(screen.getByText('Download'));
  expect(actions.onDownload).toHaveBeenCalledOnce();
  for (const hidden of [card('idle', 0), card('downloading'), card('downloaded'), card('stale')]) {
    rerender(hidden);
    expect(screen.queryByTestId('liked-offline-card')).toBeNull();
  }
});
