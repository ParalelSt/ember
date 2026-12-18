import { Suspense, lazy } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useQueries, useQuery } from './useHydrationSafeQuery';

function Likes() {
  const q = useQuery({ queryKey: ['likes'], queryFn: () => new Promise<string[]>(() => {}) });
  return <p>{q.data ? `likes ${q.data.length}` : q.isLoading ? 'loading' : 'idle'}</p>;
}
function Covers() {
  const [a, b] = useQueries({ queries: [['likes'], ['history']].map((queryKey) => ({ queryKey, queryFn: () => new Promise<string[]>(() => {}) })) });
  return <p>{`${a.data?.length ?? '-'}/${b.data?.length ?? '-'}`}</p>;
}

async function hydrateLate(tree: (C: React.ComponentType) => React.ReactNode, Section: typeof Likes, seed: (c: QueryClient) => void) {
  const html = renderToString(<QueryClientProvider client={new QueryClient()}>{tree(Section)}</QueryClientProvider>);
  const client = new QueryClient();
  let arrive!: () => void;
  const Late = lazy(() => new Promise<{ default: typeof Likes }>((r) => { arrive = () => r({ default: Section }); }));
  const container = document.createElement('div');
  container.innerHTML = html;
  document.body.appendChild(container);
  const recoverable = vi.fn();
  await act(async () => {
    hydrateRoot(container, <QueryClientProvider client={client}>{tree(Late)}</QueryClientProvider>, { onRecoverableError: recoverable });
  });
  // The saved lists come back right after the root hydrated, before the
  // late section (as QueryPersistence does).
  act(() => seed(client));
  await act(async () => { arrive(); await Promise.resolve(); });
  return { container, recoverable };
}

describe('hydration-safe query hooks', () => {
  const tree = (C: React.ComponentType) => <Suspense fallback={null}><C /></Suspense>;

  it('a section hydrating after the saved lists came back matches the server, then shows them', async () => {
    const { container, recoverable } = await hydrateLate(tree, Likes, (c) => c.setQueryData(['likes'], ['a', 'b']));
    expect(recoverable).not.toHaveBeenCalled();
    expect(container.textContent).toBe('likes 2');
    container.remove();
  });

  it('useQueries does the same', async () => {
    const { container, recoverable } = await hydrateLate(tree, Covers, (c) => { c.setQueryData(['likes'], ['a']); c.setQueryData(['history'], ['x', 'y']); });
    expect(recoverable).not.toHaveBeenCalled();
    expect(container.textContent).toBe('1/2');
    container.remove();
  });

  it('a normal client render shows cached data on the very first render', () => {
    const client = new QueryClient();
    client.setQueryData(['likes'], ['a', 'b', 'c']);
    const seen: string[] = [];
    function Spy() { const q = useQuery({ queryKey: ['likes'], queryFn: () => new Promise<string[]>(() => {}) }); seen.push(String(q.data?.length)); return null; }
    render(<QueryClientProvider client={client}><Spy /><Likes /></QueryClientProvider>);
    expect(seen[0]).toBe('3');
    expect(screen.getByText('likes 3')).toBeInTheDocument();
  });
});
