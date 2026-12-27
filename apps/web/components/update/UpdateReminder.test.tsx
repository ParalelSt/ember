import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { UpdateReminder, resetUpdateReminderForTests } from './UpdateReminder';
import { REMINDER_WORDING } from './updateReminderLook';
import { requestUpdate, resetUpdateForTests, setApplyDepsForTests, takeUpdateResume } from '@/lib/update/apply';
import { makeTrack } from '@/test-utils/fakeBackend';
import { QUIET_AFTER_PLAY_MS } from '@/lib/update/reminder';
import { usePlayerStore } from '@/stores/usePlayerStore';
import { INITIAL_UPDATE_STATE, useUpdateStore } from '@/stores/useUpdateStore';

/** The banner at the top: "[0.7.44] New version ready [Update]", stays until
 *  tapped or swiped away; once per app start; a tap updates now, even while a song
 *  plays. */

type W = Window & { Capacitor?: unknown; __TAURI_INTERNALS__?: unknown };
const reload = vi.fn();
const SHOW_LONG_MS = 10 * 60 * 1000;
const click = (id: string) => fireEvent.click(screen.getByTestId(id));
/** A drag on the bar: down at x0, moves, up at x1 (after `ms`). */
function swipe(x1: number, ms = 400) {
  const bar = screen.getByTestId('update-reminder');
  fireEvent.pointerDown(bar, { clientX: 200, pointerId: 1 });
  fireEvent.pointerMove(bar, { clientX: (200 + x1) / 2, pointerId: 1 });
  fireEvent.pointerMove(bar, { clientX: x1, pointerId: 1 });
  act(() => vi.advanceTimersByTime(ms));
  fireEvent.pointerUp(bar, { clientX: x1, pointerId: 1 });
  // The click a browser sends after a drag on the same element.
  fireEvent.click(screen.getByTestId('update-reminder-action'));
}

function offer(version = '0.7.44', canApply = true) {
  act(() => useUpdateStore.getState().set({ status: 'available', offer: { kind: 'web', version, canApply, via: canApply ? 'reload' : 'desktop' } }));
}

const realMatchMedia = window.matchMedia;
/** Pretend the window is desktop width (the md breakpoint) or phone width. */
function setDesktopWidth(desktop: boolean) {
  window.matchMedia = ((q: string) => ({
    matches: desktop && q.includes('min-width: 768px'),
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  // The bar's tests run at phone width.
  setDesktopWidth(false);
  // The desktop app (detectShell: Tauri).
  (window as W).__TAURI_INTERNALS__ = { invoke: vi.fn(async () => null) };
  vi.useFakeTimers();
  resetUpdateForTests();
  resetUpdateReminderForTests();
  useUpdateStore.setState({ ...INITIAL_UPDATE_STATE });
  usePlayerStore.setState({ isPlaying: false });
  setApplyDepsForTests({ reload, installDesktop: async () => true });
  reload.mockClear();
});

afterEach(() => {
  window.matchMedia = realMatchMedia;
  vi.useRealTimers();
  delete (window as W).Capacitor;
  delete (window as W).__TAURI_INTERNALS__;
});

describe('where the reminder runs', () => {
  it('never in a plain browser tab: a reload there is always the newest web', () => {
    delete (window as W).__TAURI_INTERNALS__;
    render(<UpdateReminder />);
    offer();
    expect(screen.queryByTestId('update-reminder')).toBeNull();
  });

  it('never in the iPhone app', () => {
    delete (window as W).__TAURI_INTERNALS__;
    (window as W).Capacitor = { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: {} };
    render(<UpdateReminder />);
    offer();
    expect(screen.queryByTestId('update-reminder')).toBeNull();
  });

  it('in the Android app', () => {
    delete (window as W).__TAURI_INTERNALS__;
    (window as W).Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: {} };
    render(<UpdateReminder />);
    offer();
    expect(screen.getByTestId('update-reminder')).toBeInTheDocument();
  });

  it('in the desktop app', () => {
    render(<UpdateReminder />);
    offer();
    expect(screen.getByTestId('update-reminder')).toBeInTheDocument();
  });
});

describe('UpdateReminder', () => {
  it('shows nothing while Ember is current', () => {
    render(<UpdateReminder />);
    expect(screen.queryByTestId('update-reminder')).toBeNull();
  });

  it('says the new version in the chip, "New version ready" and an Update button', () => {
    render(<UpdateReminder />);
    offer();
    const pill = screen.getByTestId('update-reminder');
    expect(screen.getByTestId('update-reminder-chip')).toHaveTextContent('0.7.44');
    expect(pill).toHaveTextContent(REMINDER_WORDING.ready);
    expect(screen.getByTestId('update-reminder-action')).toHaveTextContent(REMINDER_WORDING.action);
    // The version is in the chip only, not repeated in the words.
    expect(pill.textContent?.match(/0\.7\.44/g)).toHaveLength(1);
  });

  it('stays 6 seconds, then hides by itself', () => {
    render(<UpdateReminder />);
    offer();
    act(() => vi.advanceTimersByTime(5_900));
    expect(screen.getByTestId('update-reminder')).toHaveAttribute('data-phase', 'in');
    act(() => vi.advanceTimersByTime(100 + 400));
    expect(screen.queryByTestId('update-reminder')).toBeNull();
  });

  it('holding it pauses the 6 second timer; letting go restarts it', () => {
    render(<UpdateReminder />);
    offer();
    const bar = screen.getByTestId('update-reminder');
    fireEvent.pointerDown(bar, { clientX: 200, pointerId: 1 });
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.getByTestId('update-reminder')).toBeInTheDocument();
    fireEvent.pointerUp(bar, { clientX: 200, pointerId: 1 });
    act(() => vi.advanceTimersByTime(5_900));
    expect(screen.getByTestId('update-reminder')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(600));
    expect(screen.queryByTestId('update-reminder')).toBeNull();
  });

  it('has no close button; it says how to put it away', () => {
    render(<UpdateReminder />);
    offer();
    expect(screen.queryByTestId('update-reminder-close')).toBeNull();
    expect(screen.queryByLabelText('Not now')).toBeNull();
    expect(screen.getByTestId('update-reminder')).toHaveAttribute('aria-description', expect.stringContaining('Swipe away'));
  });

  it.each([
    ['left', -120],
    ['right', 120],
  ])('a swipe %s past the threshold hides it, and does not update', (_n, x) => {
    render(<UpdateReminder />);
    offer();
    swipe(200 + x);
    expect(screen.getByTestId('update-reminder')).toHaveAttribute('data-phase', 'out');
    act(() => vi.advanceTimersByTime(400));
    expect(screen.queryByTestId('update-reminder')).toBeNull();
    expect(reload).not.toHaveBeenCalled();
    // Put away, it does not come back by itself within this app start.
    offer();
    expect(screen.queryByTestId('update-reminder')).toBeNull();
  });

  it('a fast flick hides it even when short', () => {
    render(<UpdateReminder />);
    offer();
    swipe(200 + 40, 30);
    expect(screen.getByTestId('update-reminder')).toHaveAttribute('data-phase', 'out');
  });

  it('a short drag springs back and does not count as a tap on Update', () => {
    render(<UpdateReminder />);
    offer();
    swipe(200 + 40, 600);
    const bar = screen.getByTestId('update-reminder');
    expect(bar).toHaveAttribute('data-phase', 'in');
    expect(bar.style.transform).toBe('');
    expect(reload).not.toHaveBeenCalled();
  });

  it('a plain tap still updates', () => {
    render(<UpdateReminder />);
    offer();
    const bar = screen.getByTestId('update-reminder');
    fireEvent.pointerDown(bar, { clientX: 200, pointerId: 1 });
    fireEvent.pointerUp(bar, { clientX: 201, pointerId: 1 });
    click('update-reminder-action');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('a tap does not capture the pointer, so Chromium sends the click to Update (Windows app bug)', () => {
    render(<UpdateReminder />);
    offer();
    const bar = screen.getByTestId('update-reminder');
    const capture = vi.fn();
    bar.setPointerCapture = capture;
    fireEvent.pointerDown(screen.getByTestId('update-reminder-action'), { clientX: 200, pointerId: 1 });
    fireEvent.pointerMove(bar, { clientX: 202, pointerId: 1 });
    expect(capture).not.toHaveBeenCalled();
    // A real drag still captures, so the swipe keeps following the pointer.
    fireEvent.pointerMove(bar, { clientX: 260, pointerId: 1 });
    expect(capture).toHaveBeenCalledWith(1);
  });

  it('Escape hides it', () => {
    render(<UpdateReminder />);
    offer();
    fireEvent.keyDown(screen.getByTestId('update-reminder-action'), { key: 'Escape' });
    act(() => vi.advanceTimersByTime(400));
    expect(screen.queryByTestId('update-reminder')).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });

  it('comes back at the next app start after being put away', () => {
    const first = render(<UpdateReminder />);
    offer();
    swipe(-100);
    act(() => vi.advanceTimersByTime(400));
    first.unmount();
    // A new app start: the page's memory of what it showed is gone.
    resetUpdateReminderForTests();
    render(<UpdateReminder />);
    expect(screen.getByTestId('update-reminder')).toBeInTheDocument();
  });

  it('shows each version once per app start', () => {
    render(<UpdateReminder />);
    offer();
    swipe(-100);
    act(() => vi.advanceTimersByTime(400));
    // The next check finds the same update: no second reminder.
    offer();
    expect(screen.queryByTestId('update-reminder')).toBeNull();
    offer('0.7.45');
    expect(screen.getByTestId('update-reminder-chip')).toHaveTextContent('0.7.45');
  });

  it('keeps away from a song that just started', () => {
    render(<UpdateReminder />);
    act(() => usePlayerStore.setState({ isPlaying: true }));
    offer();
    expect(screen.queryByTestId('update-reminder')).toBeNull();
    act(() => vi.advanceTimersByTime(QUIET_AFTER_PLAY_MS));
    expect(screen.getByTestId('update-reminder')).toBeInTheDocument();
  });

  it('a tap while a song plays updates now with the current song and position', () => {
    render(<UpdateReminder />);
    act(() => usePlayerStore.setState({ queue: [makeTrack({ id: 'a' }), makeTrack({ id: 'b' })], index: 1, position: 95, isPlaying: true }));
    offer();
    act(() => vi.advanceTimersByTime(QUIET_AFTER_PLAY_MS));
    click('update-reminder-action');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(useUpdateStore.getState().pending).toBe(false);
    expect(takeUpdateResume([{ id: 'a' }, { id: 'b' }])).toEqual({ index: 1, trackId: 'b', positionSec: 95 });
  });

  it('a tap with nothing playing updates at once', () => {
    render(<UpdateReminder />);
    offer();
    click('update-reminder-action');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('a tap while offline waits: "Updating once back online", no reload, still visible', () => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
    try {
      render(<UpdateReminder />);
      offer();
      click('update-reminder-action');
      expect(useUpdateStore.getState().pending).toBe(true);
      expect(reload).not.toHaveBeenCalled();
      expect(screen.getByTestId('update-reminder')).toHaveTextContent(REMINDER_WORDING.waitingOnline);
      act(() => vi.advanceTimersByTime(SHOW_LONG_MS));
      expect(screen.getByTestId('update-reminder')).toBeInTheDocument();
    } finally {
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
    }
  });

  it('"Couldn\'t update" stays tappable to retry', async () => {
    const install = vi.fn(async () => false);
    setApplyDepsForTests({ reload, installDesktop: install });
    render(<UpdateReminder />);
    act(() => useUpdateStore.getState().set({ status: 'available', offer: { kind: 'shell', version: '0.4.30', canApply: true, via: 'desktop' } }));
    click('update-reminder-action');
    await act(async () => {});
    expect(screen.getByTestId('update-reminder')).toHaveTextContent(REMINDER_WORDING.failed);
    expect(screen.getByTestId('update-reminder-action')).toHaveTextContent(REMINDER_WORDING.retry);
    click('update-reminder-action');
    await act(async () => {});
    expect(install).toHaveBeenCalledTimes(2);
  });

  it('a desktop app that cannot restart itself is told to quit and reopen', () => {
    render(<UpdateReminder />);
    offer('0.4.27', false);
    expect(screen.getByTestId('update-reminder')).toHaveTextContent(REMINDER_WORDING.reopen);
    expect(screen.queryByTestId('update-reminder-action')).toHaveTextContent(REMINDER_WORDING.reopen);
    click('update-reminder-action');
    expect(reload).not.toHaveBeenCalled();
  });

  it('a required update shows "Updating": no Update button, no swipe, no Escape', () => {
    render(<UpdateReminder />);
    offer();
    act(() => useUpdateStore.getState().set({ forcing: true, applying: true }));
    const bar = screen.getByTestId('update-reminder');
    expect(bar).toHaveTextContent(REMINDER_WORDING.applying);
    expect(screen.queryByText(REMINDER_WORDING.action)).toBeNull();
    expect(bar).not.toHaveAttribute('aria-description');
    fireEvent.pointerDown(bar, { clientX: 200, pointerId: 1 });
    fireEvent.pointerMove(bar, { clientX: 20, pointerId: 1 });
    fireEvent.pointerUp(bar, { clientX: 20, pointerId: 1 });
    fireEvent.keyDown(screen.getByTestId('update-reminder-action'), { key: 'Escape' });
    act(() => vi.advanceTimersByTime(400));
    expect(screen.getByTestId('update-reminder')).toHaveAttribute('data-phase', 'in');
  });

  it('checks the host by itself a little after the app starts', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ version: '0.0.1' }), { status: 200 }));
    vi.stubGlobal('fetch', f);
    try {
      render(<UpdateReminder />);
      expect(f).not.toHaveBeenCalled();
      // 15 s, then the app's own version (asked of the shell, within 1.5 s).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(17_000);
      });
      expect(f).toHaveBeenCalledWith('/api/version', expect.objectContaining({ cache: 'no-store' }));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('UpdateReminder on a desktop width: the corner card', () => {
  beforeEach(() => setDesktopWidth(true));
  const card = () => screen.getByTestId('update-reminder');

  it('shows the card (not the bar) with version, title, line and Update', () => {
    render(<UpdateReminder />);
    offer('0.7.52');
    expect(card()).toHaveAttribute('data-variant', 'card');
    expect(card()).toHaveTextContent('0.7.52');
    expect(card()).toHaveTextContent('Update ready');
    expect(card()).not.toHaveTextContent('is ready');
    expect(card()).toHaveTextContent(REMINDER_WORDING.cardLine);
    expect(screen.getByTestId('update-reminder-chip')).toHaveTextContent('0.7.52');
    expect(screen.getByTestId('update-reminder-action')).toHaveTextContent('Update');
    expect(card().className).toContain('bottom-4');
  });

  it('sits left of the Lyrics panel', () => {
    render(<UpdateReminder />);
    offer();
    expect(card().style.right).toContain('--ember-lyrics-w');
  });

  it('hides by itself after 6 seconds', () => {
    render(<UpdateReminder />);
    offer();
    act(() => vi.advanceTimersByTime(5_900));
    expect(card()).toHaveAttribute('data-phase', 'in');
    act(() => vi.advanceTimersByTime(100 + 400));
    expect(screen.queryByTestId('update-reminder')).toBeNull();
  });

  it('hovering pauses the timer; leaving restarts it', () => {
    render(<UpdateReminder />);
    offer();
    fireEvent.pointerEnter(card());
    act(() => vi.advanceTimersByTime(60_000));
    expect(card()).toHaveAttribute('data-phase', 'in');
    fireEvent.pointerLeave(card());
    act(() => vi.advanceTimersByTime(5_900));
    expect(card()).toHaveAttribute('data-phase', 'in');
    act(() => vi.advanceTimersByTime(600));
    expect(screen.queryByTestId('update-reminder')).toBeNull();
  });

  it('a drag past the threshold slides the card away without updating', () => {
    render(<UpdateReminder />);
    offer();
    swipe(-150);
    act(() => vi.advanceTimersByTime(400));
    expect(screen.queryByTestId('update-reminder')).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });

  it('a short drag springs back and never counts as a click on Update', () => {
    render(<UpdateReminder />);
    offer();
    swipe(230, 600);
    act(() => vi.advanceTimersByTime(400));
    expect(card()).toHaveAttribute('data-phase', 'in');
    expect(reload).not.toHaveBeenCalled();
  });

  it('keyboard focus pauses it', () => {
    render(<UpdateReminder />);
    offer();
    fireEvent.focus(screen.getByTestId('update-reminder-action'));
    act(() => vi.advanceTimersByTime(60_000));
    expect(card()).toBeInTheDocument();
  });

  it('comes back at the next app start, not the same start', () => {
    const { unmount } = render(<UpdateReminder />);
    offer();
    act(() => vi.advanceTimersByTime(7_000));
    expect(screen.queryByTestId('update-reminder')).toBeNull();
    act(() => vi.advanceTimersByTime(SHOW_LONG_MS));
    expect(screen.queryByTestId('update-reminder')).toBeNull();
    unmount();
    resetUpdateReminderForTests();
    render(<UpdateReminder />);
    expect(screen.getByTestId('update-reminder')).toBeInTheDocument();
  });

  it('Update works like the bar', () => {
    render(<UpdateReminder />);
    offer();
    click('update-reminder-action');
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('a desktop shell card tap uses the install path once, and ignores repeated taps while it runs', async () => {
    let finish!: (ok: boolean) => void;
    const install = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    setApplyDepsForTests({ reload, installDesktop: install });
    render(<UpdateReminder />);
    act(() => useUpdateStore.getState().set({ status: 'available', offer: { kind: 'shell', version: '0.4.28', canApply: true, via: 'desktop' } }));
    click('update-reminder-action');
    expect(requestUpdate()).toBe('none');
    expect(install).toHaveBeenCalledTimes(1);
    expect(useUpdateStore.getState().applying).toBe(true);
    await act(async () => { finish(true); });
  });

  it('a hung desktop install returns the card to Retry', async () => {
    const install = vi.fn(() => new Promise<boolean>(() => {}));
    setApplyDepsForTests({ reload, installDesktop: install });
    render(<UpdateReminder />);
    act(() => useUpdateStore.getState().set({ status: 'available', offer: { kind: 'shell', version: '0.4.28', canApply: true, via: 'desktop' } }));
    click('update-reminder-action');
    await act(async () => { vi.advanceTimersByTime(60_001); });
    expect(useUpdateStore.getState().applying).toBe(false);
    expect(useUpdateStore.getState().applyFailed).toBe(true);
    expect(screen.getByTestId('update-reminder-action')).toHaveTextContent(REMINDER_WORDING.retry);
  });

  it('the Updating state never auto-hides and has no button', () => {
    render(<UpdateReminder />);
    offer();
    act(() => useUpdateStore.getState().set({ forcing: true, applying: true }));
    act(() => vi.advanceTimersByTime(SHOW_LONG_MS));
    expect(card()).toHaveAttribute('data-phase', 'in');
    expect(card()).toHaveTextContent(REMINDER_WORDING.applying);
    expect(screen.queryByTestId('update-reminder-action')).toBeNull();
  });

  it('a failed update shows Retry and hides 6 seconds after the failure', () => {
    render(<UpdateReminder />);
    act(() => useUpdateStore.getState().set({ status: 'available', offer: { kind: 'shell', version: '0.4.30', canApply: true, via: 'desktop' } }));
    act(() => vi.advanceTimersByTime(7_000));
    expect(screen.queryByTestId('update-reminder')).toBeNull();
    act(() => useUpdateStore.getState().set({ applyFailed: true }));
    expect(screen.getByTestId('update-reminder-action')).toHaveTextContent(REMINDER_WORDING.retry);
    act(() => vi.advanceTimersByTime(5_000));
    expect(card()).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1_500));
    expect(screen.queryByTestId('update-reminder')).toBeNull();
  });
});

describe('UpdateReminder on a phone width', () => {
  it('keeps the full-width bar (swipeable, hides after 6 seconds)', () => {
    render(<UpdateReminder />);
    offer();
    expect(screen.getByTestId('update-reminder')).not.toHaveAttribute('data-variant');
    act(() => vi.advanceTimersByTime(SHOW_LONG_MS));
    expect(screen.queryByTestId('update-reminder')).toBeNull();
  });
});
