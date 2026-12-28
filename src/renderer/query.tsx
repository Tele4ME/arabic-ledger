import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { useCallback, useId, type ReactNode } from 'react';
import { call } from './api';

/**
 * Data lives in the main process on the same machine, so there is no "offline" for the UI: networkMode 'always' stops React Query
 * from pausing requests when the OS reports no internet (which would freeze an offline-first app). Mutations invalidate everything
 * (see useAct) — correct by construction for an accounting app where one posting changes many screens.
 */
export const queryClient = new QueryClient({
  defaultOptions: { queries: { networkMode: 'always', retry: false, refetchOnWindowFocus: false, staleTime: 0, gcTime: 5 * 60_000 }, mutations: { networkMode: 'always' } }
});
export const QueryProvider = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;

/** Shared, cached read of one channel: every screen asking for the same channel+payload shares one request and one cache entry. */
export function useCall<T>(channel: string, payload?: unknown, opts: { staleMs?: number; enabled?: boolean } = {}) {
  const q = useQuery({ queryKey: ['call', channel, payload ?? null], queryFn: () => call<T>(channel, payload), staleTime: opts.staleMs ?? 15_000, enabled: opts.enabled ?? true });
  return { data: (q.data ?? null) as T | null, error: q.error ? (q.error as Error).message : null, loading: q.isPending && q.fetchStatus !== 'idle', reload: useCallback(() => { void q.refetch(); }, [q.refetch]) };
}

/** Drop-in for the old useLoad(fn, deps): same return shape, now backed by the query client (dedupe, error state, no flicker on reload). */
export function useLoadQ<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const id = useId();
  const q = useQuery({ queryKey: ['load', id, ...deps], queryFn: fn, staleTime: 0, gcTime: 0 });
  return { data: (q.data ?? null) as T | null, error: q.error ? (q.error as Error).message : null, loading: q.isPending, reload: useCallback(() => { void q.refetch(); }, [q.refetch]) };
}
