import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  fireEvent.click(screen.getByLabelText('Update offline copy'));
  expect(actions.onUpdate).toHaveBeenCalledOnce();
  rerender(<DownloadButton {...actions} state="downloading" progress={{ current: 3, total: 10 }} />);
  expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '3');
  fireEvent.click(screen.getByLabelText('Cancel download'));
  expect(actions.onCancel).toHaveBeenCalledOnce();
});

it('only removes a downloaded copy after confirmation', async () => {
  const onRemove = vi.fn();
  render(<DownloadButton state="downloaded" onDownload={vi.fn()} onUpdate={vi.fn()} onCancel={vi.fn()} onRemove={onRemove} />);
  const button = screen.getByLabelText('Downloaded, remove offline copy');
  fireEvent.click(button);
  expect(screen.getByText('Remove the offline copy?')).toBeVisible();
  fireEvent.click(screen.getByText('Cancel'));
  expect(onRemove).not.toHaveBeenCalled();
  fireEvent.click(button);
  fireEvent.click(screen.getByText('Remove'));
  await waitFor(() => expect(onRemove).toHaveBeenCalledOnce());
});
