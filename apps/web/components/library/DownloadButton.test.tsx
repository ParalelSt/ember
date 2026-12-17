import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { DownloadButton } from './DownloadButton';

vi.mock('@/components/ui/dialog', () => import('@/test-utils/dialogMock'));

// O7: the web/desktop download path only survives while Ember stays open in
// that tab (no service worker fronts the app shell, so a reload or an
// offline launch can't even load the page to read the saved files back).
// The idle button used to promise plain "offline playback" regardless of
// platform, which is only true for Android's native downloads.
describe('DownloadButton (idle)', () => {
  const props = {
    state: 'idle' as const,
    onDownload: vi.fn(),
    onCancel: vi.fn(),
    onRemove: vi.fn(),
    onUpdate: vi.fn(),
  };

  it('promises full offline playback on native (Android)', () => {
    render(<DownloadButton {...props} native />);
    expect(screen.getByRole('button', { name: /Download for offline/ })).toHaveAttribute(
      'title',
      'Save this collection for offline playback',
    );
  });

  it('is honest about the tab needing to stay open on web/desktop', () => {
    render(<DownloadButton {...props} />);
    const button = screen.getByRole('button', { name: /Download for offline/ });
    expect(button).toHaveAttribute('title', 'Plays offline while Ember stays open in this tab');
    expect(button.getAttribute('title')).not.toMatch(/^Save this collection/);
  });
});

it('routes idle, stale and running clicks and reports progress', () => {
  const actions = { onDownload: vi.fn(), onUpdate: vi.fn(), onCancel: vi.fn(), onRemove: vi.fn() };
  const { rerender } = render(<DownloadButton {...actions} state="idle" />);
  fireEvent.click(screen.getByLabelText('Download for offline'));
  expect(actions.onDownload).toHaveBeenCalledOnce();
  rerender(<DownloadButton {...actions} state="stale" />);
  expect(screen.getByLabelText('Update offline copy')).toHaveTextContent('Update');
  fireEvent.click(screen.getByLabelText('Update offline copy'));
  expect(actions.onUpdate).toHaveBeenCalledOnce();
  rerender(<DownloadButton {...actions} state="downloading" progress={{ current: 3, total: 10 }} />);
  expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '3');
  expect(screen.getByLabelText('Cancel download')).toHaveTextContent('3 of 10');
  fireEvent.click(screen.getByLabelText('Cancel download'));
  expect(actions.onCancel).toHaveBeenCalledOnce();
});

it('only removes a downloaded copy after confirmation', async () => {
  const onRemove = vi.fn();
  render(<DownloadButton state="downloaded" onDownload={vi.fn()} onUpdate={vi.fn()} onCancel={vi.fn()} onRemove={onRemove} />);
  const button = screen.getByLabelText('Downloaded, remove offline copy');
  expect(button).toHaveTextContent('Downloaded');
  fireEvent.click(button);
  expect(screen.getByText('Remove the offline copy?')).toBeVisible();
  fireEvent.click(screen.getByText('Cancel'));
  expect(onRemove).not.toHaveBeenCalled();
  fireEvent.click(button);
  fireEvent.click(screen.getByText('Remove'));
  await waitFor(() => expect(onRemove).toHaveBeenCalledOnce());
});

vi.mock('@/components/ui/sheet', () => import('@/test-utils/dialogMock'));

it.each([200, 201, 500, 1001])('offers only smaller limits for %i songs', (count) => {
  const onDownload = vi.fn();
  render(<DownloadButton state="idle" collection={{ name: 'Mix', count }} onDownload={onDownload}
    onCancel={vi.fn()} onRemove={vi.fn()} onUpdate={vi.fn()} />);
  fireEvent.click(screen.getByText('Download'));
  if (count === 200) {
    expect(onDownload).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).toBeNull();
    return;
  }
  expect(onDownload).not.toHaveBeenCalled();
  expect(screen.getByText('Download Mix')).toBeVisible();
  expect(screen.getByText('~480.0 MB')).toBeVisible();
  expect(screen.getAllByRole('radio')).toHaveLength(count > 500 ? 4 : 2);
  expect(screen.getByRole('radio', { name: count > 500 ? /Newest 500/ : /Newest 100/ })).toBeChecked();
  if (count > 500) expect(screen.getByText('~2.4 GB')).toBeVisible();
  fireEvent.click(screen.getByText('Newest 100'));
  fireEvent.click(screen.getByRole('button', { name: 'Download' }));
  expect(onDownload).toHaveBeenCalledWith(100);
});

it('estimates from saved files, cancels and allows All without a fixed limit', () => {
  useOfflineStore.setState({ totalBytes: 12e6, trackFiles: { a: '/a', b: '/b' } });
  const onDownload = vi.fn();
  const { unmount } = render(<DownloadButton state="idle" collection={{ name: 'Likes', count: 300 }}
    onDownload={onDownload} onCancel={vi.fn()} onRemove={vi.fn()} onUpdate={vi.fn()} />);
  fireEvent.click(screen.getByText('Download'));
  expect(screen.getByText('~600.0 MB')).toBeVisible();
  fireEvent.click(screen.getByText('Cancel'));
  expect(onDownload).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Download'));
  fireEvent.click(screen.getByText('All 300'));
  fireEvent.click(screen.getByRole('button', { name: 'Download' }));
  expect(onDownload).toHaveBeenCalledWith(undefined);
  unmount();
  useOfflineStore.setState(useOfflineStore.getInitialState());
});
