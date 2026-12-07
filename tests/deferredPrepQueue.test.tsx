import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DeferredPrepQueue } from '../src/components/DeferredPrepQueue';
import { applyReadyRequests, listAssistRequests, queueProductionPrep, type AssistRequestRow } from '../src/lib/assistQueue';
import { getSupabase } from '../src/sync/supabaseClient';

vi.mock('../src/sync/supabaseClient', () => ({ getSupabase: vi.fn() }));
vi.mock('../src/lib/assistQueue', async (original) => ({
  ...(await original<typeof import('../src/lib/assistQueue')>()),
  applyReadyRequests: vi.fn(),
  listAssistRequests: vi.fn(),
  queueProductionPrep: vi.fn(),
  discardAssistRequest: vi.fn(),
}));

const row = (id: string, status: AssistRequestRow['status'], error: string | null = null) =>
  ({ id, kind: 'production_prep', status, payload: {}, reply: null, error, attempts: 1, created_at: '' }) as unknown as AssistRequestRow;

describe('DeferredPrepQueue', () => {
  beforeEach(() => {
    vi.mocked(getSupabase).mockReturnValue({} as never);
    vi.mocked(applyReadyRequests).mockResolvedValue([]);
    vi.mocked(listAssistRequests).mockResolvedValue([row('a', 'pending'), row('b', 'done'), row('c', 'failed', 'bad reply')]);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('renders nothing without Supabase', () => {
    vi.mocked(getSupabase).mockReturnValue(null);
    const { container } = render(<DeferredPrepQueue bookId="b" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the queue counts and a failed request with its reason', async () => {
    render(<DeferredPrepQueue bookId="b" />);
    expect(await screen.findByText('1 queued · 1 ready to apply · 1 failed')).toBeTruthy();
    expect(screen.getByText('Queued prep failed: bad reply')).toBeTruthy();
  });

  it('queues the book and reports it', async () => {
    vi.mocked(queueProductionPrep).mockResolvedValue('queued');
    render(<DeferredPrepQueue bookId="b" />);
    await userEvent.click(await screen.findByRole('button', { name: 'Queue production prep for later' }));
    await waitFor(() => expect(queueProductionPrep).toHaveBeenCalledWith('b'));
    expect(await screen.findByText(/Queued\. The box will generate it/)).toBeTruthy();
  });

  it('reports what was applied and refreshes the plan', async () => {
    vi.mocked(applyReadyRequests).mockResolvedValue([{ id: 'b', bookId: 'b', saved: 2, skipped: 1, problems: [] }]);
    const onApplied = vi.fn();
    render(<DeferredPrepQueue bookId="b" onApplied={onApplied} />);
    expect(await screen.findByText('Applied queued prep to 2 sentences · 1 skipped (changed or already prepared).')).toBeTruthy();
    expect(onApplied).toHaveBeenCalled();
  });
});
