import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { OFFLINE_PLAYING_TEXT, OFFLINE_STALLED_TEXT, OfflineBadge, offlineBadgeText } from './OfflineBadge';
import { useAutoCacheStore } from '@/stores/useAutoCacheStore';
import { resetConnectivityForTests, setConnectivity } from '@/stores/useConnectivity';

beforeEach(() => useAutoCacheStore.setState({ online: true, offlineStalled: false }));

afterEach(() => resetConnectivityForTests('online'));

describe('OfflineBadge', () => {
  it("stays quiet while the shell's offline line shows (one notice)", () => {
    useAutoCacheStore.setState({ online: false });
    render(<OfflineBadge inline />);
    act(() => setConnectivity('offline'));
    expect(screen.queryByTestId('offline-badge')).toBeNull();
    act(() => resetConnectivityForTests('online'));
    expect(screen.getByTestId('offline-badge')).toBeInTheDocument();
  });

  it("still shows a stalled song while the shell's offline line shows", () => {
    useAutoCacheStore.setState({ online: false, offlineStalled: true });
    render(<OfflineBadge inline />);
    act(() => setConnectivity('offline'));
    expect(screen.getByTestId('offline-badge')).toHaveAttribute('data-stalled', 'true');
  });

  it('says nothing online', () => {
    expect(offlineBadgeText(true, false)).toBeNull();
    render(<OfflineBadge />);
    expect(screen.queryByTestId('offline-badge')).toBeNull();
  });

  it('offline, says cached songs are playing, then that nothing is cached ahead', () => {
    render(<OfflineBadge />);
    act(() => useAutoCacheStore.setState({ online: false }));
    expect(screen.getByRole('status')).toHaveAttribute('aria-label', OFFLINE_PLAYING_TEXT);
    // The desktop pill is short, so the song keeps its room.
    expect(screen.getByRole('status')).toHaveTextContent(/^Offline$/);
    act(() => useAutoCacheStore.setState({ offlineStalled: true }));
    expect(screen.getByRole('status')).toHaveAttribute('aria-label', OFFLINE_STALLED_TEXT);
    act(() => useAutoCacheStore.setState({ online: true, offlineStalled: false }));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('inline (the phone bar) spells the whole state out', () => {
    useAutoCacheStore.setState({ online: false, offlineStalled: true });
    render(<OfflineBadge inline />);
    expect(screen.getByRole('status')).toHaveTextContent(OFFLINE_STALLED_TEXT);
  });
});
