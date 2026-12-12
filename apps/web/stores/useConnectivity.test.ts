import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { onlineManager } from '@tanstack/react-query';
import {
  CONNECTIVITY_SESSION_KEY,
  PING_MIN_GAP_MS,
  PING_RETRY_MS,
  PING_RETRY_OFFLINE_MS,
  REMEMBER_MS,
  bindQueryOnline,
  connectivityStatus,
  noteRequestFailed,
  noteServerAnswered,
  pingServer,
  resetConnectivityForTests,
  setConnectivity,
  settleConnectivity,
  startingStatus,
  useConnectivity,
} from './useConnectivity';

const setOnLine = (v: boolean) => Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => v });
const answer = (status: number) => ({ ok: status < 400, status, headers: new Headers(), json: async () => ({}) });

beforeEach(() => {
  setOnLine(true);
  resetConnectivityForTests('online');
});

afterEach(() => {
  resetConnectivityForTests('online');
  setOnLine(true);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('startingStatus: what a page starts as', () => {
  it('is online with no evidence otherwise', () => {
    expect(startingStatus('')).toBe('online');
    expect(startingStatus('?q=x')).toBe('online');
  });

  it("is offline on the Android app's hint, or the shell worker's Library redirect", () => {
    expect(startingStatus('?ember-offline=1')).toBe('offline');
    expect(startingStatus('?offline=1')).toBe('offline');
  });

  it('is offline when the previous page of this tab was, moments ago', () => {
    const now = 1_000_000;
    sessionStorage.setItem(CONNECTIVITY_SESSION_KEY, JSON.stringify({ status: 'offline', at: now - 1000 }));
    expect(startingStatus('', now)).toBe('offline');
    sessionStorage.setItem(CONNECTIVITY_SESSION_KEY, JSON.stringify({ status: 'server-down', at: now - 1000 }));
    expect(startingStatus('', now)).toBe('server-down');
  });

  it('does not trust an old or broken memory', () => {
    const now = 100 * REMEMBER_MS;
    sessionStorage.setItem(CONNECTIVITY_SESSION_KEY, JSON.stringify({ status: 'offline', at: now - REMEMBER_MS - 1 }));
    expect(startingStatus('', now)).toBe('online');
    sessionStorage.setItem(CONNECTIVITY_SESSION_KEY, '{bad');
    expect(startingStatus('', now)).toBe('online');
  });
});

describe('connectivity transitions', () => {
  it('follows the browser events', () => {
    act(() => {
      setOnLine(false);
      window.dispatchEvent(new Event('offline'));
    });
    expect(connectivityStatus()).toBe('offline');
    act(() => {
      setOnLine(true);
      window.dispatchEvent(new Event('online'));
    });
    expect(connectivityStatus()).toBe('online');
  });

  it('remembers a non-online state for the next page load of this tab, and forgets it once online', () => {
    setConnectivity('server-down');
    expect(JSON.parse(sessionStorage.getItem(CONNECTIVITY_SESSION_KEY)!).status).toBe('server-down');
    setConnectivity('online');
    expect(sessionStorage.getItem(CONNECTIVITY_SESSION_KEY)).toBeNull();
  });

  it('a failed call with the browser offline is offline, without a ping', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    setOnLine(false);
    noteRequestFailed();
    expect(connectivityStatus()).toBe('offline');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a failed call with the browser online pings: no answer is server-down', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetchMock);
    noteRequestFailed();
    await vi.waitFor(() => expect(connectivityStatus()).toBe('server-down'));
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/api\/version$/);
  });

  it("a gateway's 502 is server-down, any answer from Ember is online", async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(502)));
    expect(await pingServer({ force: true })).toBe('server-down');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(200)));
    expect(await pingServer({ force: true })).toBe('online');
    expect(connectivityStatus()).toBe('online');
  });

  it('a failed ping with the browser offline is offline', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    setOnLine(false);
    expect(await pingServer({ force: true })).toBe('offline');
  });

  it('pings at most once per gap however many calls fail', async () => {
    const fetchMock = vi.fn().mockResolvedValue(answer(200));
    vi.stubGlobal('fetch', fetchMock);
    noteRequestFailed();
    noteRequestFailed();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    noteRequestFailed();
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(PING_MIN_GAP_MS).toBeGreaterThan(0);
  });

  it('any answer from Ember to an api call is online again', () => {
    setConnectivity('server-down');
    noteServerAnswered();
    expect(connectivityStatus()).toBe('online');
  });

  it('while server-down it asks again every PING_RETRY_MS, and stops once online', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(answer(503));
    vi.stubGlobal('fetch', fetchMock);
    setConnectivity('server-down');
    await vi.advanceTimersByTimeAsync(PING_RETRY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(connectivityStatus()).toBe('server-down');
    fetchMock.mockResolvedValue(answer(200));
    await vi.advanceTimersByTimeAsync(PING_RETRY_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(connectivityStatus()).toBe('online');
    await vi.advanceTimersByTimeAsync(PING_RETRY_MS * 3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('offline per the browser still asks the server (every PING_RETRY_OFFLINE_MS), and an answer wins', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetchMock);
    setOnLine(false);
    setConnectivity('offline');
    await vi.advanceTimersByTimeAsync(PING_RETRY_OFFLINE_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(connectivityStatus()).toBe('offline');
    // navigator.onLine was wrong: the server answers.
    fetchMock.mockResolvedValue(answer(200));
    await vi.advanceTimersByTimeAsync(PING_RETRY_OFFLINE_MS);
    expect(connectivityStatus()).toBe('online');
  });

  it('a settle on a false navigator.onLine checks with the server, and a server answer is not undone by the next settle', async () => {
    const fetchMock = vi.fn().mockResolvedValue(answer(200));
    vi.stubGlobal('fetch', fetchMock);
    setOnLine(false);
    settleConnectivity();
    await vi.waitFor(() => expect(connectivityStatus()).toBe('online'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    settleConnectivity();
    noteRequestFailed();
    expect(connectivityStatus()).toBe('online');
  });

  it('a real offline event is believed again after a server answer beat navigator.onLine', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(200)));
    setOnLine(false);
    settleConnectivity();
    await vi.waitFor(() => expect(connectivityStatus()).toBe('online'));
    act(() => { window.dispatchEvent(new Event('offline')); });
    expect(connectivityStatus()).toBe('offline');
  });

  it('useConnectivity re-renders on a change', () => {
    const { result } = renderHook(() => useConnectivity());
    expect(result.current).toBe('online');
    act(() => setConnectivity('offline'));
    expect(result.current).toBe('offline');
  });
});

describe('bindQueryOnline: queries pause instead of erroring', () => {
  it('drives TanStack onlineManager from the store', () => {
    bindQueryOnline(onlineManager);
    expect(onlineManager.isOnline()).toBe(true);
    act(() => setConnectivity('offline'));
    expect(onlineManager.isOnline()).toBe(false);
    act(() => setConnectivity('server-down'));
    expect(onlineManager.isOnline()).toBe(false);
    act(() => setConnectivity('online'));
    expect(onlineManager.isOnline()).toBe(true);
  });
});
