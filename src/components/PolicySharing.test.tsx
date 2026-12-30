import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PolicySharing } from './PolicySharing';
import { apiService } from '@/lib/apiService';
import { PUBLIC_ORG } from '@/lib/publicPolicies';
import type { Policy } from '@/types/policies';

vi.mock('@/hooks/useOrganization', () => ({ useOrganization: () => ({ organization: { id: 'org-1' } }) }));
vi.mock('@/hooks/useCognitoAuth', () => ({ useAuth: () => ({ user: { userId: 'member' } }) }));
vi.mock('@/lib/apiService', () => ({
  apiService: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
  errorMessage: (error: Error) => error.message,
  getApiData: (response: { data: unknown }) => response.data,
}));

const policy = { id: 'p-1', title: 'Compost prompt' } as Policy;
const publicShare = { state_id: 's-1', target_org_id: PUBLIC_ORG.id, target_org_name: 'Public', note: '', shared_at: '2026-12-30T06:00:00Z', shared_by: 'Mae' };

const show = (shares: object[], organizations = [{ id: 'org-1', name: 'Ours' }, { id: 'org-2', name: 'Partner' }]) => {
  vi.mocked(apiService.get).mockImplementation(async (url: string) => (url.startsWith('/api/shares/') ? { shares } : { data: organizations }));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PolicySharing policy={policy} />
    </QueryClientProvider>,
  );
};

describe('PolicySharing', () => {
  beforeEach(() => {
    vi.mocked(apiService.post).mockReset().mockResolvedValue({});
    vi.mocked(apiService.delete).mockReset().mockResolvedValue({});
  });

  it('offers Public beside the other organizations, and shares with it', async () => {
    show([]);
    expect(screen.queryByRole('button', { name: 'Copy public link' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    expect(await screen.findByLabelText('Partner')).toBeInTheDocument();
    expect(screen.queryByLabelText('Ours')).toBeNull();
    fireEvent.click(screen.getByLabelText(/^Public/));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(apiService.post).toHaveBeenCalledWith('/api/shares', expect.objectContaining({
      entity_type: 'policy', entity_id: 'p-1', target_org_id: PUBLIC_ORG.id, target_org_name: 'Public',
    })));
  });

  it('lists Public once for those who already see it', async () => {
    show([], [{ id: 'org-2', name: 'Partner' }, PUBLIC_ORG]);
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    await screen.findByLabelText('Partner');
    expect(screen.getAllByLabelText(/^Public/)).toHaveLength(1);
  });

  it('gives the links of a public one, says who shared it, and can stop it', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    show([publicShare]);
    fireEvent.click(await screen.findByRole('button', { name: 'Copy public link' }));
    expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/\/policies\/p-1$/));
    fireEvent.click(screen.getByRole('button', { name: 'Copy link for AI tools' }));
    expect(writeText).toHaveBeenLastCalledWith(expect.stringMatching(/\/api\/public\/policies\/p-1\/text$/));
    vi.unstubAllGlobals();

    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    expect(await screen.findByText('Shared by Mae on Dec 30, 2026')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(/^Public/));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(apiService.delete).toHaveBeenCalledWith('/api/shares/s-1'));
  });
});
