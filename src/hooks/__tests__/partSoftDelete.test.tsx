import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { apiService } from '@/lib/apiService';
import { useAssetMutations } from '../useAssetMutations';
import { useCombinedAssets } from '../useCombinedAssets';

vi.mock('@/lib/apiService', () => ({
  apiService: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  getApiData: vi.fn((r) => r?.data ?? r),
}));
vi.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/hooks/useUserNames', () => ({ useUserNames: () => ({ getUserName: vi.fn(), userMap: {} }) }));
vi.mock('@/hooks/useOrganization', () => ({
  useOrganization: () => ({ organization: { id: 'org-1' }, accessibleOrganizations: [{ id: 'org-1' }] }),
}));
vi.mock('@/hooks/useSharedOrgs', () => ({ useSharedOrgs: () => ({ selectedOrgs: [] }) }));

const inUse = { id: 'p1', name: 'Bolts', removed_at: null, created_at: '', updated_at: '' };
const removed = { id: 'p2', name: 'Old washers', removed_at: '2026-12-01T00:00:00Z', created_at: '', updated_at: '' };

let queryClient: QueryClient;
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  vi.clearAllMocks();
  vi.mocked(apiService.get).mockImplementation(async (url: string) => {
    if (url.startsWith('/parts')) {
      return { data: url.includes('include_removed=true') ? [inUse, removed] : [inUse] };
    }
    return { data: [] };
  });
});

describe('part remove / restore mutations', () => {
  it('deletePart returns the server outcome (removed vs deleted)', async () => {
    const { result } = renderHook(() => useAssetMutations(), { wrapper });
    vi.mocked(apiService.delete).mockResolvedValueOnce({ data: { id: 'p1', removed: true } });
    let out: unknown;
    await act(async () => { out = await result.current.deletePart.mutateAsync('p1'); });
    expect(apiService.delete).toHaveBeenCalledWith('/parts/p1');
    expect(out).toEqual({ id: 'p1', removed: true });

    vi.mocked(apiService.delete).mockResolvedValueOnce({ data: { id: 'p1', deleted: true } });
    await act(async () => { out = await result.current.deletePart.mutateAsync('p1'); });
    expect(out).toEqual({ id: 'p1', deleted: true });
  });

  it('restorePart posts to /parts/{id}/restore', async () => {
    const { result } = renderHook(() => useAssetMutations(), { wrapper });
    vi.mocked(apiService.post).mockResolvedValueOnce({ data: { ...removed, removed_at: null } });
    await act(async () => { await result.current.restorePart.mutateAsync('p2'); });
    expect(apiService.post).toHaveBeenCalledWith('/parts/p2/restore', {});
  });
});

describe('useCombinedAssets with removed parts', () => {
  it('hides removed parts and does not request include_removed when the switch is off', async () => {
    const { result } = renderHook(() => useCombinedAssets(false, { skipPagination: true }), { wrapper });
    await waitFor(() => expect(result.current.assets.map((a) => a.id)).toEqual(['p1']));
    const urls = vi.mocked(apiService.get).mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes('include_removed'))).toBe(false);
  });

  it('lists only removed parts, marked with removed_at, when the switch is on', async () => {
    const { result } = renderHook(() => useCombinedAssets(true, { skipPagination: true }), { wrapper });
    await waitFor(() => expect(result.current.assets.map((a) => a.id)).toEqual(['p2']));
    expect(result.current.assets[0].removed_at).toBe('2026-12-01T00:00:00Z');
    const urls = vi.mocked(apiService.get).mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes('include_removed=true'))).toBe(true);
  });
});
