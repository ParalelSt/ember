import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { DownloadProgress } from './DownloadProgress';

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
