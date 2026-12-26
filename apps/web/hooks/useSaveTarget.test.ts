import { afterEach, describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useOfflineStore } from '@/stores/useOfflineStore';
import { useSaveTarget } from './useSaveTarget';

type W = Window & { __TAURI_INTERNALS__?: unknown };

afterEach(() => {
  delete (window as W).__TAURI_INTERNALS__;
  useOfflineStore.setState({ savedReady: false });
});

describe('useSaveTarget', () => {
  it('a browser: browser', () => {
    expect(renderHook(() => useSaveTarget()).result.current).toBe('browser');
  });

  it('the desktop app: none until the shell answers, then desktop', () => {
    (window as W).__TAURI_INTERNALS__ = {};
    useOfflineStore.setState({ savedReady: false });
    const { result } = renderHook(() => useSaveTarget());
    expect(result.current).toBe('none');
    act(() => useOfflineStore.setState({ savedReady: true }));
    expect(result.current).toBe('desktop');
  });
});
