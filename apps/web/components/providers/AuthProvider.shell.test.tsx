import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render } from '@testing-library/react';

/** The Android app's offline shell keeps whole pages, rendered for the
 *  signed-in account: a sign-out, or a session the server ended, purges
 *  them (lib/shellSw/client purgeShellSw), and the sign-out waits for it a
 *  moment before leaving for /auth. Nothing changes outside the app. */

const authStore = {
  token: 'tok',
  isValid: true,
  record: { id: 'u1', email: 'a@b.c' } as Record<string, unknown> | null,
  save: vi.fn(),
  onChange: () => () => {},
  clear: vi.fn(),
};
vi.mock('@/lib/pocketbase/client', () => ({
  createClient: () => ({ authStore, collection: () => ({ authRefresh: vi.fn(async () => ({})) }), files: { getURL: () => '' } }),
}));
vi.mock('@/stores/usePrivacyStore', () => ({ usePrivacyStore: { getState: () => ({ load: vi.fn() }) } }));
vi.mock('@/stores/useChangelogStore', () => ({ useChangelogStore: { getState: () => ({ load: vi.fn() }), setState: vi.fn() } }));
vi.mock('@/stores/useSettingsStore', () => ({
  useSettingsStore: { getState: () => ({ loadPlugins: vi.fn(), resetPluginSync: vi.fn() }) },
}));
vi.mock('@/stores/useThemeStore', () => ({
  useThemeStore: { getState: () => ({ loadTheme: vi.fn(async () => {}), resetThemeSync: vi.fn() }) },
  registerThemeCookieWriter: () => {},
}));
vi.mock('@/lib/logger/client', () => ({ logger: { error: vi.fn(), breadcrumb: vi.fn(), warn: vi.fn() } }));
vi.mock('next/navigation', () => ({ usePathname: () => '/library' }));
vi.mock('@/lib/androidDiscord', () => ({ setAndroidDiscordSharing: vi.fn() }));
const shell = vi.hoisted(() => ({
  wanted: true,
  purgeShellSw: vi.fn(async () => {}),
}));
vi.mock('@/lib/shellSw/client', () => ({
  shellSwWanted: () => shell.wanted,
  purgeShellSw: shell.purgeShellSw,
}));

const { AuthProvider, useAuth } = await import('./AuthProvider');
const { sessionExpired } = await import('@/lib/sessionExpired');

const user = { id: 'u1', email: 'a@b.c', name: 'A', avatarUrl: null, isAdmin: false };

function renderWithSignOut() {
  const box: { signOut: (() => Promise<void>) | null } = { signOut: null };
  function Grab() {
    box.signOut = useAuth().signOut;
    return null;
  }
  render(<AuthProvider initialUser={user}><Grab /></AuthProvider>);
  return box;
}

beforeEach(() => {
  shell.wanted = true;
  shell.purgeShellSw.mockReset();
  shell.purgeShellSw.mockImplementation(async () => {});
});
afterEach(() => vi.useRealTimers());

describe('AuthProvider and the offline shell', () => {
  it('a sign-out purges the saved pages before it leaves for /auth', async () => {
    let purgedBeforeLeaving = false;
    shell.purgeShellSw.mockImplementation(async () => {
      purgedBeforeLeaving = !window.location.href.endsWith('/auth');
    });
    const box = renderWithSignOut();
    await act(async () => {
      await box.signOut!();
    });
    expect(shell.purgeShellSw).toHaveBeenCalledTimes(1);
    expect(purgedBeforeLeaving).toBe(true);
  });

  it('a purge that never answers holds the sign-out for a moment only', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    shell.purgeShellSw.mockImplementation(() => new Promise(() => {}));
    const box = renderWithSignOut();
    let done = false;
    await act(async () => {
      void box.signOut!().then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(1600);
    });
    expect(done).toBe(true);
  });

  it('a session the server ended purges them too', () => {
    renderWithSignOut();
    act(() => sessionExpired());
    expect(shell.purgeShellSw).toHaveBeenCalledTimes(1);
  });

  it('outside the Android app nothing is asked', async () => {
    shell.wanted = false;
    const box = renderWithSignOut();
    await act(async () => {
      await box.signOut!();
    });
    act(() => sessionExpired());
    expect(shell.purgeShellSw).not.toHaveBeenCalled();
  });
});
