import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import { ClientResponseError } from 'pocketbase';
import { resetConnectivityForTests, setConnectivity } from '@/stores/useConnectivity';

/** Offline (the Android app's start with no network), nobody is signed out
 *  over a token that expired or a server that cannot be asked. Only a real
 *  401 from Ember, which needs a connection, ends the session. */

const authRefresh = vi.hoisted(() => vi.fn());
const authStore = vi.hoisted(() => ({
  token: '',
  isValid: true,
  record: null as Record<string, unknown> | null,
  save: vi.fn(),
  onChange: () => () => {},
  clear: vi.fn(),
}));
vi.mock('@/lib/pocketbase/client', () => ({
  createClient: () => ({ authStore, collection: () => ({ authRefresh }), files: { getURL: () => '' } }),
}));
vi.mock('next/navigation', () => ({ usePathname: () => '/library' }));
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

const { AuthProvider, useAuth, LAST_USER_KEY } = await import('./AuthProvider');
const { sessionExpired } = await import('@/lib/sessionExpired');

/** A PocketBase-shaped token for user `id`, expired an hour ago. */
function expiredToken(id: string): string {
  const b64 = (o: object) => btoa(JSON.stringify(o)).replace(/=+$/, '');
  return `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ id, exp: Math.floor(Date.now() / 1000) - 3600 })}.sig`;
}

const me = { id: 'u1', email: 'a@b.c', name: 'A', avatarUrl: null, isAdmin: false };

function mount(initialUser: typeof me | null) {
  const seen: { user: unknown } = { user: 'unset' };
  function Grab() {
    seen.user = useAuth().user;
    return null;
  }
  render(<AuthProvider initialUser={initialUser}><Grab /></AuthProvider>);
  return seen;
}

beforeEach(() => {
  authRefresh.mockReset();
  authStore.clear.mockClear();
  authStore.token = expiredToken('u1');
  authStore.isValid = false;
  authStore.record = null;
  localStorage.clear();
});

afterEach(() => act(() => resetConnectivityForTests('online')));

describe('AuthProvider offline', () => {
  it('keeps the server-rendered user offline although the token expired', async () => {
    act(() => setConnectivity('offline'));
    const seen = mount(me);
    await new Promise((r) => setTimeout(r, 0));
    expect(seen.user).toEqual(me);
    expect(authStore.clear).not.toHaveBeenCalled();
    expect(authRefresh).not.toHaveBeenCalled();
  });

  it('an expired token offline still names its user: the record in the cookie', async () => {
    act(() => setConnectivity('offline'));
    authStore.record = { id: 'u1', email: 'a@b.c', name: 'A' };
    const seen = mount(null);
    await waitFor(() => expect((seen.user as { id?: string } | null)?.id).toBe('u1'));
    expect(authStore.clear).not.toHaveBeenCalled();
  });

  it('a token-only cookie offline: the user last seen here with that id', async () => {
    localStorage.setItem(LAST_USER_KEY, JSON.stringify(me));
    act(() => setConnectivity('offline'));
    const seen = mount(null);
    await waitFor(() => expect(seen.user).toEqual(me));
  });

  it('never takes the remembered user of another account', async () => {
    localStorage.setItem(LAST_USER_KEY, JSON.stringify({ ...me, id: 'someone-else' }));
    act(() => setConnectivity('offline'));
    const seen = mount(null);
    await new Promise((r) => setTimeout(r, 0));
    expect(seen.user).toBeNull();
  });

  it('a refresh that gets no answer keeps the cookie user on screen', async () => {
    authStore.isValid = true;
    authStore.record = { id: 'u1', email: 'a@b.c', name: 'A' };
    authRefresh.mockRejectedValue(new ClientResponseError({ status: 0, originalError: new TypeError('Failed to fetch') }));
    const seen = mount(null);
    await waitFor(() => expect((seen.user as { id?: string } | null)?.id).toBe('u1'));
    expect(authStore.clear).not.toHaveBeenCalled();
  });

  it('remembers the signed-in user for the next offline start', () => {
    mount(me);
    expect(JSON.parse(localStorage.getItem(LAST_USER_KEY)!)).toEqual(me);
  });
});

describe('AuthProvider online', () => {
  it('a 401 from Ember signs out and forgets the remembered user', () => {
    mount(me);
    act(() => sessionExpired());
    expect(authStore.clear).toHaveBeenCalled();
    expect(localStorage.getItem(LAST_USER_KEY)).toBeNull();
  });

  it('an expired token online with no server user stays signed out (proxy and the 401 rule decide)', async () => {
    const seen = mount(null);
    await new Promise((r) => setTimeout(r, 0));
    expect(seen.user).toBeNull();
    expect(authRefresh).not.toHaveBeenCalled();
  });
});

describe('AuthProvider back online', () => {
  it('a session started offline is checked once the connection is back: refused, it ends', async () => {
    act(() => setConnectivity('offline'));
    authStore.record = { id: 'u1', email: 'a@b.c', name: 'A' };
    authRefresh.mockRejectedValue(new ClientResponseError({ status: 401, response: { message: 'expired' } }));
    const seen = mount(null);
    await waitFor(() => expect((seen.user as { id?: string } | null)?.id).toBe('u1'));
    expect(authRefresh).not.toHaveBeenCalled();
    act(() => setConnectivity('online'));
    await waitFor(() => expect(authRefresh).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(authStore.clear).toHaveBeenCalledTimes(1));
    // Only the first time: a later blip does not ask again.
    act(() => setConnectivity('offline'));
    act(() => setConnectivity('online'));
    await new Promise((r) => setTimeout(r, 0));
    expect(authRefresh).toHaveBeenCalledTimes(1);
  });

  it('checked and still valid: nobody is signed out', async () => {
    act(() => setConnectivity('offline'));
    authStore.record = { id: 'u1', email: 'a@b.c', name: 'A' };
    authRefresh.mockResolvedValue({});
    mount(null);
    act(() => setConnectivity('online'));
    await waitFor(() => expect(authRefresh).toHaveBeenCalledTimes(1));
    expect(authStore.clear).not.toHaveBeenCalled();
  });

  it('a session that started online is not asked again on a reconnect', async () => {
    mount(me);
    act(() => setConnectivity('offline'));
    act(() => setConnectivity('online'));
    await new Promise((r) => setTimeout(r, 0));
    expect(authRefresh).not.toHaveBeenCalled();
  });
});
