import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import PublicPolicyPage from './PublicPolicyPage';

const policy = {
  title: 'Compost prompt', state: 'Compost is planned', status: 'active', organization: 'Growers', updated_at: '2026-12-01T06:00:00Z',
  text: '# Steps\n\n- Turn it\n- Water it\n\n<script>window.hacked = true</script>\n\n<img src=x onerror="window.hacked = true">\n\n[bad](javascript:alert(1))',
};
const answer = vi.fn();

const show = () => render(
  <MemoryRouter initialEntries={['/policies/p-1']}>
    <Routes><Route path="/policies/:policyId" element={<PublicPolicyPage />} /></Routes>
  </MemoryRouter>,
);

describe('PublicPolicyPage', () => {
  beforeEach(() => vi.stubGlobal('fetch', answer.mockReset().mockResolvedValue({ ok: true, status: 200, json: async () => ({ policy }) })));
  afterEach(() => vi.unstubAllGlobals());

  it('shows the policy formatted, without a session and without running anything in it', async () => {
    const { container } = show();
    expect(await screen.findByRole('heading', { name: 'Compost prompt' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Steps' })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByText(/Growers · Last changed Dec 1, 2026/)).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();
    expect(container.querySelector('script, img')).toBeNull();
    expect(container.querySelector('a')?.getAttribute('href') ?? '').not.toContain('javascript');
    expect(answer).toHaveBeenCalledWith(expect.stringMatching(/\/api\/public\/policies\/p-1$/), { cache: 'no-store' });
  });

  it('copies the text as written', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Copy text' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(policy.text));
  });

  it('says when it is retired', async () => {
    answer.mockResolvedValue({ ok: true, status: 200, json: async () => ({ policy: { ...policy, status: 'deprecated' } }) });
    show();
    expect(await screen.findByRole('status')).toHaveTextContent('This policy is retired');
  });

  it('says when there is none, and when it could not be loaded', async () => {
    answer.mockResolvedValue({ ok: false, status: 404 });
    const { unmount } = show();
    expect(await screen.findByRole('heading', { name: 'Policy not found' })).toBeInTheDocument();
    unmount();
    answer.mockResolvedValue({ ok: false, status: 500 });
    show();
    expect(await screen.findByText(/Could not load/)).toBeInTheDocument();
  });
});
