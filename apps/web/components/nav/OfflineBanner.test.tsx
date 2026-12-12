import { afterEach, describe, expect, it } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { OFFLINE_BANNER_TEXT, OfflineBanner } from './OfflineBanner';
import { resetConnectivityForTests, setConnectivity } from '@/stores/useConnectivity';

afterEach(() => act(() => resetConnectivityForTests('online')));

describe('OfflineBanner', () => {
  it('renders nothing while online', () => {
    render(<OfflineBanner />);
    expect(screen.queryByTestId('offline-banner')).toBeNull();
  });

  it('says offline, or that Ember cannot be reached, and leaves once online', () => {
    render(<OfflineBanner />);
    act(() => setConnectivity('offline'));
    expect(screen.getByRole('status')).toHaveTextContent(OFFLINE_BANNER_TEXT.offline);
    act(() => setConnectivity('server-down'));
    expect(screen.getByRole('status')).toHaveTextContent(OFFLINE_BANNER_TEXT['server-down']);
    act(() => setConnectivity('online'));
    expect(screen.queryByTestId('offline-banner')).toBeNull();
  });
});
