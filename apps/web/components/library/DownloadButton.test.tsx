import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { makeTrack } from '@/test-utils/fakeBackend';
import { DownloadButton } from './DownloadButton';

vi.mock('@/components/ui/dialog', () => import('@/test-utils/dialogMock'));

const newest = Array.from({ length: 60 }, (_, i) => makeTrack({ id: String(i) }));
const data = { newest, saved: new Set<string>(), files: {}, name: 'Mix', onChoose: vi.fn() };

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
    ...data,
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

it('keeps saying Download while running; progress is only in the bottom pill; Stop is in the menu', () => {
  const actions = { ...data, onDownload: vi.fn(), onCancel: vi.fn(), onRemove: vi.fn() };
  render(<DownloadButton {...actions} state="downloading" progress={{ current: 3, total: 10 }} />);
  const button = screen.getByLabelText('Download for offline');
  expect(button).toHaveTextContent(/^Download$/);
  expect(screen.queryByRole('progressbar')).toBeNull();
  fireEvent.click(button);
  fireEvent.click(screen.getByText('Stop download'));
  expect(actions.onCancel).toHaveBeenCalledOnce();
});

it('shows no check mark, even when everything is downloaded', () => {
  const { container } = render(<DownloadButton state="downloaded" onDownload={vi.fn()} {...data} onCancel={vi.fn()} onRemove={vi.fn()} />);
  expect(container.querySelectorAll('svg')).toHaveLength(1);
  expect(container.querySelector('svg')?.outerHTML).not.toMatch(/check/i);
});

it('only removes a downloaded copy after confirmation', async () => {
  const onRemove = vi.fn();
  render(<DownloadButton state="downloaded" onDownload={vi.fn()} {...data} onCancel={vi.fn()} onRemove={onRemove} />);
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

it.each(['Download all', 'Pick an amount'])('confirms %s and allows cancellation', async path => {
  const onDownload = vi.fn();
  render(<DownloadButton {...data} state="idle" onDownload={onDownload} onRemove={vi.fn()} onCancel={vi.fn()} />);
  const choose = () => {
    fireEvent.click(screen.getByLabelText('Download for offline'));
    expect(screen.getByText('Download Mix')).toBeVisible();
    expect(screen.queryByText('Remove downloaded songs')).toBeNull();
    fireEvent.click(screen.getByText(path));
    if (path === 'Pick an amount') {
      expect(screen.getByRole('slider')).toHaveValue('50');
      fireEvent.change(screen.getByRole('slider'), { target: { value: '3' } });
      expect(screen.getByText('Newest 3 songs')).toBeVisible();
      fireEvent.click(screen.getByText('Continue'));
    }
    expect(screen.getByText(`Download ${path === 'Download all' ? 60 : 3} songs?`)).toBeVisible();
  };
  choose();
  fireEvent.click(screen.getByText('Cancel'));
  choose();
  expect(onDownload).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Download' }));
  expect(onDownload).toHaveBeenCalledWith(path === 'Download all' ? undefined : newest.slice(0, 3));
});

it('counts skipped files and offers confirmed partial removal', () => {
  const onRemove = vi.fn();
  render(<DownloadButton {...data} state="idle" saved={new Set(['0'])} files={{ 0: 'file' }}
    onDownload={vi.fn()} onRemove={onRemove} onCancel={vi.fn()} />);
  fireEvent.click(screen.getByLabelText('Download for offline'));
  fireEvent.click(screen.getByText('Download all'));
  expect(screen.getByText('Download 59 more songs?')).toBeVisible();
  expect(screen.getByText('About 180.3 MB. 1 already downloaded.')).toBeVisible();
  fireEvent.click(screen.getByText('Cancel'));
  fireEvent.click(screen.getByLabelText('Download for offline'));
  fireEvent.click(screen.getByText('Remove downloaded songs'));
  expect(screen.getByText('Remove 1 downloaded songs from this device?')).toBeVisible();
  expect(onRemove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Remove'));
  expect(onRemove).toHaveBeenCalledOnce();
});
