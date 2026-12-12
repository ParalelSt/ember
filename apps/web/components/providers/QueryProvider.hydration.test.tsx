import { describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot } from 'react-dom/client';
import { onlineManager, useQuery } from '@tanstack/react-query';
import { QueryProvider } from './QueryProvider';
import { resetConnectivityForTests, setConnectivity } from '@/stores/useConnectivity';

/** A page the Android app opened offline (or one that remembered Ember was
 *  down) is the server's HTML: it must hydrate as the server rendered it
 *  (queries "fetching"), and pause right after, without a fetch going out. */

describe('QueryProvider hydration offline', () => {
  it('hydrates the server render without a mismatch, then pauses the queries', async () => {
    const fn = vi.fn(() => Promise.resolve('data'));
    function Probe() {
      const q = useQuery({ queryKey: ['hydrate-probe'], queryFn: fn });
      return <p>{q.isLoading ? 'loading' : q.fetchStatus}</p>;
    }
    const app = <QueryProvider><Probe /></QueryProvider>;
    const html = renderToString(app);
    expect(html).toContain('loading');

    // The client starts offline (the hint), as the store does at import.
    act(() => setConnectivity('offline'));
    const container = document.createElement('div');
    container.innerHTML = html;
    document.body.appendChild(container);
    const recoverable = vi.fn();
    await act(async () => {
      hydrateRoot(container, app, { onRecoverableError: recoverable });
    });
    expect(recoverable).not.toHaveBeenCalled();
    expect(container.textContent).toBe('paused');
    expect(onlineManager.isOnline()).toBe(false);
    expect(fn).not.toHaveBeenCalled();
    act(() => resetConnectivityForTests('online'));
  });
});
