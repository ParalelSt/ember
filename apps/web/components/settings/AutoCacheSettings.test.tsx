import { describe, expect, it, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AUTO_CACHE_UNAVAILABLE_TEXT, AUTO_CACHE_UPDATE_APP_TEXT, AutoCacheSettings, CacheSize } from './AutoCacheSettings';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useAutoCacheStore } from '@/stores/useAutoCacheStore';
import { noneAdapter, type CacheAdapter } from '@/lib/autoCache/adapter';

vi.mock('@/components/ui/slider', () => import('@/test-utils/sliderMock'));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const clear = vi.fn(async () => {});
const adapter: CacheAdapter = {
  ...noneAdapter,
  kind: 'opfs',
  clear,
  stats: () => ({ bytes: 34 * 1024 * 1024, count: 9, cap: 250 * 1024 * 1024 }),
};

beforeEach(() => {
  clear.mockClear();
  useSettingsStore.setState({ autoCacheEnabled: true, autoCacheGb: 2 });
  useAutoCacheStore.setState({ adapter, supported: true, needsAppUpdate: false, stats: adapter.stats(), cancelInFlight: null });
});

describe('AutoCacheSettings', () => {
  it('tapping the row flips the setting once, and so does tapping the switch', () => {
    render(<AutoCacheSettings />);
    fireEvent.click(screen.getByTestId('toggle-row-tap'));
    expect(useSettingsStore.getState().autoCacheEnabled).toBe(false);
    fireEvent.click(screen.getByRole('switch'));
    expect(useSettingsStore.getState().autoCacheEnabled).toBe(true);
  });

  it('a row that cannot be switched has no tap area', () => {
    useAutoCacheStore.setState({ supported: false });
    render(<AutoCacheSettings />);
    expect(screen.queryByTestId('toggle-row-tap')).toBeNull();
  });

  it('shows the switch with its default and the storage line', () => {
    render(<AutoCacheSettings />);
    expect(screen.getByRole('switch', { name: 'Turn off Cache upcoming songs' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText(/on Wi-Fi and mobile data/)).toBeInTheDocument();
    // There is no mobile data switch: caching always works on it.
    expect(screen.queryByRole('button', { name: /mobile data/ })).toBeNull();
    expect(screen.getAllByRole('switch', { name: /^Turn (on|off) / })).toHaveLength(1);
    expect(screen.getByTestId('auto-cache-stats')).toHaveTextContent('Using 34.0 MB of 2 GB, 9 songs');
  });

  it('the switch flips the device setting', () => {
    render(<AutoCacheSettings />);
    fireEvent.click(screen.getByRole('switch', { name: 'Turn off Cache upcoming songs' }));
    expect(useSettingsStore.getState().autoCacheEnabled).toBe(false);
    fireEvent.click(screen.getByRole('switch', { name: 'Turn on Cache upcoming songs' }));
    expect(useSettingsStore.getState().autoCacheEnabled).toBe(true);
  });

  it('Clear cached songs stops the download in flight and empties the cache', async () => {
    const cancel = vi.fn();
    useAutoCacheStore.setState({ cancelInFlight: cancel });
    render(<AutoCacheSettings />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear cached songs' }));
    await waitFor(() => expect(clear).toHaveBeenCalled());
    expect(cancel).toHaveBeenCalled();
  });

  it('says so where this device cannot cache', () => {
    useAutoCacheStore.setState({ adapter: noneAdapter, supported: false });
    render(<AutoCacheSettings />);
    expect(screen.getByText(AUTO_CACHE_UNAVAILABLE_TEXT)).toBeInTheDocument();
    expect(screen.queryByTestId('auto-cache-stats')).toBeNull();
    expect(screen.getByRole('switch', { name: 'Turn off Cache upcoming songs' })).toBeDisabled();
  });

  it('an app too old for the cache says to update it', () => {
    useAutoCacheStore.setState({ adapter: noneAdapter, supported: false, needsAppUpdate: true });
    render(<AutoCacheSettings />);
    expect(screen.getByText(AUTO_CACHE_UPDATE_APP_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(AUTO_CACHE_UNAVAILABLE_TEXT)).toBeNull();
  });

  it('re-reads the totals of a cache that lives outside the page', async () => {
    let bytes = 1024 * 1024;
    const reload = vi.fn(async () => { bytes = 5 * 1024 * 1024; });
    const native: CacheAdapter = {
      ...noneAdapter,
      kind: 'android-native',
      stats: () => ({ bytes, count: bytes > 1024 * 1024 ? 2 : 1, cap: 300 * 1024 * 1024 }),
      reload,
    };
    useAutoCacheStore.setState({ adapter: native, supported: true, stats: native.stats() });
    render(<AutoCacheSettings />);
    await waitFor(() => expect(screen.getByTestId('auto-cache-stats')).toHaveTextContent('Using 5.0 MB of 2 GB, 2 songs'));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

it('previews keyboard changes until release', () => {
  render(<AutoCacheSettings />);
  const slider = screen.getByRole('slider', { name: 'Cache size' });
  fireEvent.change(slider, { target: { value: '3' } });
  expect(screen.getByLabelText('Cache size in GB')).toHaveValue('3');
  expect(useSettingsStore.getState().autoCacheGb).toBe(2);
  fireEvent.keyUp(slider, { key: 'ArrowRight' });
  expect(screen.getByTestId('auto-cache-stats')).toHaveTextContent('of 3 GB');
});

it('counts reusable cache space, clamps on Enter and reverts empty edits', () => {
  const GB = 1024 ** 3;
  useAutoCacheStore.setState({ stats: { ...adapter.stats(), bytes: GB, disk: { total: 10 * GB, free: 6.5 * GB } } });
  render(<AutoCacheSettings />);
  const input = screen.getByLabelText('Cache size in GB');
  expect(screen.getByRole('slider', { name: 'Cache size' })).toHaveAttribute('max', '7');
  fireEvent.change(input, { target: { value: '12' } });
  expect(useSettingsStore.getState().autoCacheGb).toBe(2);
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(useSettingsStore.getState().autoCacheGb).toBe(7);
  fireEvent.change(input, { target: { value: '' } });
  fireEvent.blur(input);
  expect(input).toHaveValue('7');
});

it('waits for pointer release and keeps the saved limit on a full disk', () => {
  useSettingsStore.setState({ autoCacheGb: 12 });
  useAutoCacheStore.setState({ stats: { ...adapter.stats(), disk: { total: 1e11, free: 0 } } });
  render(<AutoCacheSettings />);
  const slider = screen.getByRole('slider', { name: 'Cache size' });
  expect(slider).toHaveAttribute('max', '12');
  fireEvent.change(slider, { target: { value: '8' } });
  expect(screen.getByLabelText('Cache size in GB')).toHaveValue('8');
  expect(useSettingsStore.getState().autoCacheGb).toBe(12);
  fireEvent.pointerUp(slider);
  expect(useSettingsStore.getState().autoCacheGb).toBe(8);
});

it('keeps the 1, 2 or 5 GB choice for Android app builds that report no disk space', () => {
  const old: CacheAdapter = { ...adapter, kind: 'android-native' };
  useAutoCacheStore.setState({ adapter: old, stats: adapter.stats() });
  const { rerender } = render(<CacheSize />);
  expect(screen.queryByRole('slider')).toBeNull();
  expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(['1 GB', '2 GB', '5 GB']);
  useAutoCacheStore.setState({ stats: { ...adapter.stats(), disk: { total: 1e11, free: 5e10 } } });
  rerender(<CacheSize />);
  expect(screen.getByRole('slider', { name: 'Cache size' })).toBeInTheDocument();
});

it('draws no number spinner and ignores letters in the GB box', () => {
  render(<CacheSize />);
  const input = screen.getByLabelText('Cache size in GB');
  expect(input).toHaveAttribute('type', 'text');
  fireEvent.change(input, { target: { value: '4x' } });
  expect(input).toHaveValue('4');
  fireEvent.blur(input);
  expect(useSettingsStore.getState().autoCacheGb).toBe(4);
});

it('caps the slider at what the browser lets Ember keep in a tab', async () => {
  const GB = 1024 ** 3;
  const estimate = vi.fn(async () => ({ quota: 3 * GB, usage: 0.5 * GB }));
  vi.stubGlobal('navigator', { ...navigator, storage: { estimate } });
  useAutoCacheStore.setState({ adapter: { ...adapter, kind: 'opfs' }, stats: adapter.stats() });
  render(<CacheSize />);
  await waitFor(() => expect(screen.getByRole('slider', { name: 'Cache size' })).toHaveAttribute('max', '2'));
  vi.unstubAllGlobals();
});
