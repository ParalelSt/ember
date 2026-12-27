import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useOfflineStore } from '@/stores/useOfflineStore';
import type { SavedSong } from '@/lib/saveFile/types';

const save = vi.hoisted(() => ({
  target: 'android' as string,
  remove: vi.fn<(id: string, deleteFile: boolean) => Promise<void>>(async () => {}),
  retry: vi.fn<(s: unknown) => Promise<void>>(async () => {}),
  showFolder: vi.fn(async () => {}),
}));
vi.mock('@/lib/saveFile', () => ({
  removeSavedSong: (id: string, d: boolean) => save.remove(id, d),
  retrySavedSong: (s: unknown) => save.retry(s),
  showSavedFolder: () => save.showFolder(),
  saveTarget: () => save.target,
}));
// The popup as plain elements: this test is about the list's wiring.
vi.mock('@/components/ui/popup', () => ({
  Popup: ({ open, title, description, actionLabel, onAction, children }: { open: boolean; title: ReactNode; description: ReactNode; actionLabel: ReactNode; onAction: () => void; children: ReactNode }) =>
    open ? (
      <div role="dialog" aria-label={String(title)}>
        <p>{description}</p>
        {children}
        <button type="button" onClick={onAction}>{actionLabel}</button>
      </div>
    ) : null,
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const { SavedSongsList, SavedSongsRows, savedSongLine } = await import('./SavedSongs');

const song = (over: Partial<SavedSong>): SavedSong => ({
  id: 'youtube:a', title: 'One More Time', artist: 'Daft Punk', fileName: 'Daft Punk - One More Time.m4a',
  location: 'Music/Ember', bytes: 4 * 1024 * 1024, state: 'saved', savedAt: 2, ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  save.target = 'android';
  useOfflineStore.setState({ saved: [] });
});

describe('savedSongLine', () => {
  it('says where it is and how big', () => {
    expect(savedSongLine(song({}))).toBe('Daft Punk · Music/Ember · 4.0 MB');
    expect(savedSongLine(song({ state: 'saving' }))).toBe('Daft Punk · Saving…');
    expect(savedSongLine(song({ state: 'failed', reason: 'storage' }))).toBe("Couldn't save (Not enough storage)");
    expect(savedSongLine(song({ state: 'failed', reason: null }))).toBe("Couldn't save");
    expect(savedSongLine(song({ reason: 'old-android' }))).toMatch(/Kept in Ember only/);
  });
});

describe('Settings > Downloads: Saved songs', () => {
  it('not there until something is saved (not advertised)', () => {
    render(<SavedSongsList />);
    expect(screen.queryByTestId('saved-songs')).toBeNull();
  });

  it('lists the saved songs, newest first, with Remove and Retry for a failed one', () => {
    useOfflineStore.setState({ saved: [song({ id: 'old', title: 'Old', savedAt: 1 }), song({ id: 'new', title: 'New', savedAt: 5, state: 'failed', reason: 'http' })] });
    render(<SavedSongsList />);
    const items = within(screen.getByTestId('saved-songs')).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([expect.stringContaining('New'), expect.stringContaining('Old')]);
    fireEvent.click(within(items[0]).getByRole('button', { name: 'Retry' }));
    expect(save.retry).toHaveBeenCalledWith(expect.objectContaining({ id: 'new' }));
    expect(within(items[1]).queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('Remove asks first; the file stays unless ticked', async () => {
    useOfflineStore.setState({ saved: [song({})] });
    render(<SavedSongsList />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    const dialog = screen.getByRole('dialog', { name: 'Remove saved song?' });
    expect(dialog).toHaveTextContent('Also delete the file in Music/Ember');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(save.remove).toHaveBeenCalledWith('youtube:a', false));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Removed "One More Time"'));
  });

  it('ticked, the file goes too', async () => {
    useOfflineStore.setState({ saved: [song({})] });
    render(<SavedSongsList />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    fireEvent.click(screen.getByTestId('saved-delete-file'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(save.remove).toHaveBeenCalledWith('youtube:a', true));
  });

  it('a song still saving cannot be removed yet', () => {
    useOfflineStore.setState({ saved: [song({ state: 'saving' })] });
    render(<SavedSongsList />);
    expect(screen.getByRole('button', { name: 'Remove' })).toBeDisabled();
  });

  it('desktop rows have Show in folder', () => {
    save.target = 'desktop';
    useOfflineStore.setState({ saved: [song({ location: '/Users/me/Music/Ember' })] });
    render(<SavedSongsRows />);
    expect(screen.getByRole('region', { name: 'Saved songs' })).toHaveTextContent('/Users/me/Music/Ember');
    fireEvent.click(screen.getByRole('button', { name: 'Show in folder' }));
    expect(save.showFolder).toHaveBeenCalled();
  });
});
