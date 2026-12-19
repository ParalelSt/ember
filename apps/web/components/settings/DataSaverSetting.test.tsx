import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { DATA_SAVER_DESCRIPTION, DataSaverSwitch } from './DataSaverSetting';
import { useSettingsStore } from '@/stores/useSettingsStore';

/** Settings > Downloads: the Data saver switch, off by default, offered only
 *  where the small Opus copy plays. */

type W = { Capacitor?: unknown; __TAURI_INTERNALS__?: unknown };
const w = window as unknown as W;
const app = (platform: 'ios' | 'android') => {
  w.Capacitor = { isNativePlatform: () => true, getPlatform: () => platform };
};

beforeEach(() => useSettingsStore.setState({ dataSaver: false }));
afterEach(() => {
  delete w.Capacitor;
  delete w.__TAURI_INTERNALS__;
});

describe('Data saver setting', () => {
  it('is off by default', () => {
    useSettingsStore.persist.clearStorage();
    expect(useSettingsStore.getInitialState().dataSaver).toBe(false);
  });

  it('the Android app shows it with its trade-off, and a tap turns it on', () => {
    app('android');
    render(<DataSaverSwitch />);
    expect(screen.getByText('Data saver')).toBeTruthy();
    expect(screen.getByText(DATA_SAVER_DESCRIPTION)).toBeTruthy();
    fireEvent.click(screen.getByRole('switch'));
    expect(useSettingsStore.getState().dataSaver).toBe(true);
  });

  it('the iPhone app has no Data saver switch', () => {
    app('ios');
    render(<DataSaverSwitch />);
    expect(screen.queryByTestId('data-saver-setting')).toBeNull();
    expect(screen.queryByText('Data saver')).toBeNull();
  });

  it('the desktop app has none either', () => {
    w.__TAURI_INTERNALS__ = {};
    render(<DataSaverSwitch />);
    expect(screen.queryByTestId('data-saver-setting')).toBeNull();
  });
});
