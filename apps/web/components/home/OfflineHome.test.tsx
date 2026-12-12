import type { ComponentProps } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useOfflineStore } from '@/stores/useOfflineStore';

/** Home offline: the downloaded collections (lib/offline/source), with the
 *  Library's cards; the plain placeholder when nothing is downloaded. */

const device = vi.hoisted(() => ({ collections: undefined as { id: string; name: string }[] | undefined }));
vi.mock('@/hooks/useOfflineFallback', () => ({ useOfflineCollections: () => device.collections }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: ComponentProps<'a'>) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

const { OfflineHome, OFFLINE_HOME_LINE } = await import('./OfflineHome');

beforeEach(() => {
  device.collections = undefined;
  useOfflineStore.setState({ pins: [] });
});

describe('OfflineHome', () => {
  it('shows the downloaded collections the device lists, and a short line', () => {
    device.collections = [{ id: 'liked', name: 'Liked songs' }, { id: 'pl1', name: 'Road trip' }];
    render(<OfflineHome />);
    expect(screen.getByText(OFFLINE_HOME_LINE)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Downloaded' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Road trip/ })).toHaveAttribute('href', '/playlist/pl1');
    expect(screen.getByRole('link', { name: /Liked songs/ })).toHaveAttribute('href', '/library/liked');
    expect(screen.queryByRole('heading', { name: "You're offline" })).toBeNull();
  });

  it('until the device answers, the offline store\'s pins stand in', () => {
    useOfflineStore.setState({ pins: [{ id: 'pl2', name: 'Gym', total: 2, done: 2, failed: 0, downloading: false, trackIds: ['a', 'b'] }] });
    render(<OfflineHome />);
    expect(screen.getByRole('link', { name: /Gym/ })).toHaveAttribute('href', '/playlist/pl2');
  });

  it('with nothing downloaded, the offline placeholder as before', () => {
    device.collections = [];
    render(<OfflineHome />);
    expect(screen.getByRole('heading', { name: "You're offline" })).toBeInTheDocument();
    expect(screen.queryByTestId('offline-home')).toBeNull();
  });
});
