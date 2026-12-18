import { Suspense, lazy } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot } from 'react-dom/client';
import { QueryClient } from '@tanstack/react-query';
import { useQuery } from '@/hooks/useHydrationSafeQuery';
import { QueryProvider } from './QueryProvider';
import { QueryPersistence } from './QueryPersistence';
import { saveQueryCache } from '@/lib/query/persist';

vi.mock('@/components/providers/AuthProvider', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));

/** React #418 on Home (2026-12-18): the saved lists come back as soon as the
 *  app starts, and a Home section that hydrated after that rendered them
 *  where the server rendered "loading". Now the late section matches the
 *  server, and the lists still show without waiting for the page. */

function Likes() {
  const q = useQuery({ queryKey: ['likes'], queryFn: () => new Promise<string[]>(() => {}) });
  return <p>{q.data ? `likes ${q.data.length}` : 'loading'}</p>;
}

afterEach(() => { localStorage.clear(); document.body.innerHTML = ''; });

describe('QueryPersistence and streamed sections', () => {
  it('a section that hydrates late matches the server and shows the saved lists at once', async () => {
    const saved = new QueryClient();
    saved.setQueryData(['likes'], ['a', 'b']);
    saveQueryCache(saved, 'u1');

    const html = renderToString(<QueryProvider><QueryPersistence /><Suspense fallback={null}><Likes /></Suspense></QueryProvider>);
    expect(html).toContain('loading');

    // On the client the section's code is still on its way, so React
    // hydrates it after the rest of the page (as a streamed section is).
    let arrive!: () => void;
    const LateLikes = lazy(() => new Promise<{ default: typeof Likes }>((r) => { arrive = () => r({ default: Likes }); }));
    const container = document.createElement('div');
    container.innerHTML = html;
    document.body.appendChild(container);
    const recoverable = vi.fn();
    await act(async () => {
      hydrateRoot(container, <QueryProvider><QueryPersistence /><Suspense fallback={null}><LateLikes /></Suspense></QueryProvider>, { onRecoverableError: recoverable });
    });
    await act(async () => { arrive(); await Promise.resolve(); });
    expect(recoverable).not.toHaveBeenCalled();
    expect(container.textContent).toBe('likes 2');
  });
});
