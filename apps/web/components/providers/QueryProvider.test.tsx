import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { OFFLINE_EDIT_MESSAGE, QueryProvider, isOfflineEditError, queryRetry } from './QueryProvider';
import { resetConnectivityForTests, setConnectivity } from '@/stores/useConnectivity';

/** A refusal (4xx) is the server's answer: asked again a second later it
 *  says the same, and a 429 asked again only meets the limit again. No
 *  answer at all, or a 5xx, gets one more try. */

const withStatus = (status: number) => Object.assign(new Error(`Request failed: ${status}`), { status });

describe('queryRetry', () => {
  it.each([400, 403, 404, 410, 429])('never asks again after a %i', (status) => {
    expect(queryRetry(0, withStatus(status))).toBe(false);
  });

  it('asks once more after a 5xx or no answer, then stops', () => {
    expect(queryRetry(0, withStatus(500))).toBe(true);
    expect(queryRetry(0, new TypeError('Failed to fetch'))).toBe(true);
    expect(queryRetry(1, new TypeError('Failed to fetch'))).toBe(false);
  });
});

function Probe({ fn }: { fn: () => Promise<unknown> }) {
  const q = useQuery({ queryKey: ['probe'], queryFn: fn });
  return <div>{q.isError ? 'failed' : 'loading'}</div>;
}

describe('QueryProvider', () => {
  it('a rate-limited query is not sent again a second later', async () => {
    const fn = vi.fn(() => Promise.reject(withStatus(429)));
    render(<QueryProvider><Probe fn={fn} /></QueryProvider>);
    await waitFor(() => expect(screen.getByText('failed')).toBeInTheDocument(), { timeout: 3000 });
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('QueryProvider offline (stores/useConnectivity)', () => {
  afterEach(() => act(() => resetConnectivityForTests('online')));

  it('a query offline pauses instead of failing, and runs once back online', async () => {
    act(() => setConnectivity('offline'));
    const fn = vi.fn(() => Promise.resolve('data'));
    function Paused() {
      const q = useQuery({ queryKey: ['paused-probe'], queryFn: fn });
      return <div>{q.isError ? 'failed' : q.data ?? q.fetchStatus}</div>;
    }
    render(<QueryProvider><Paused /></QueryProvider>);
    expect(screen.getByText('paused')).toBeInTheDocument();
    expect(fn).not.toHaveBeenCalled();
    act(() => setConnectivity('online'));
    await waitFor(() => expect(screen.getByText('data')).toBeInTheDocument());
  });

  it('an edit offline is refused at once with the offline message, never sent later', async () => {
    act(() => setConnectivity('server-down'));
    const send = vi.fn(() => Promise.resolve('ok'));
    let error: unknown = null;
    function Edit() {
      const m = useMutation({ mutationFn: send, onError: (e) => { error = e; } });
      return <button onClick={() => m.mutate()}>{m.status}</button>;
    }
    render(<QueryProvider><Edit /></QueryProvider>);
    act(() => screen.getByRole('button').click());
    await waitFor(() => expect(screen.getByText('error')).toBeInTheDocument());
    expect(isOfflineEditError(error)).toBe(true);
    expect((error as Error).message).toBe(OFFLINE_EDIT_MESSAGE);
    act(() => setConnectivity('online'));
    await new Promise((r) => setTimeout(r, 10));
    expect(send).not.toHaveBeenCalled();
  });
});
