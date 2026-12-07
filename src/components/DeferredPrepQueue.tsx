import { useCallback, useEffect, useState } from 'react';

import {
  applyReadyRequests,
  discardAssistRequest,
  listAssistRequests,
  queueProductionPrep,
  summarizeQueue,
  type AssistRequestRow,
} from '../lib/assistQueue';
import { getSupabase } from '../sync/supabaseClient';

function describeApplied(saved: number, skipped: number, problems: number): string {
  const parts = [`Applied queued prep to ${saved} sentence${saved === 1 ? '' : 's'}`];
  if (skipped > 0) parts.push(`${skipped} skipped (changed or already prepared)`);
  if (problems > 0) parts.push(`${problems} reply problem${problems === 1 ? '' : 's'}`);
  return `${parts.join(' · ')}.`;
}

/**
 * Queue production prep for the box to generate later (no Tailscale needed: the request goes through Supabase), and apply
 * what the box has finished. Hidden entirely when Supabase is not configured.
 */
export function DeferredPrepQueue({ bookId, onApplied }: { bookId: string; onApplied?: () => void }) {
  const [rows, setRows] = useState<AssistRequestRow[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const available = getSupabase() !== null;

  const refresh = useCallback(async () => {
    try {
      const outcomes = await applyReadyRequests();
      const saved = outcomes.reduce((sum, o) => sum + o.saved, 0);
      const skipped = outcomes.reduce((sum, o) => sum + o.skipped, 0);
      const problems = outcomes.reduce((sum, o) => sum + o.problems.length, 0);
      if (outcomes.length > 0) {
        setMessage(describeApplied(saved, skipped, problems));
        onApplied?.();
      }
      setRows(await listAssistRequests());
    } catch {
      // Offline or signed out: the queue is optional, so stay quiet.
    }
  }, [onApplied]);

  useEffect(() => {
    if (available) void refresh();
  }, [available, refresh]);

  if (!available) return null;
  const summary = summarizeQueue(rows);
  const failed = rows.filter((r) => r.status === 'failed');

  async function queue() {
    setBusy(true);
    setMessage(null);
    try {
      const result = await queueProductionPrep(bookId);
      setMessage(
        result === 'queued'
          ? 'Queued. The box will generate it when it is free; it is applied the next time you open this panel or the app.'
          : result === 'already-queued'
            ? 'Already queued.'
            : result === 'nothing-to-do'
              ? 'Every sentence in this book already has production prep.'
              : 'Queueing needs the cloud account.',
      );
      setRows(await listAssistRequests());
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Could not queue the request.');
    } finally {
      setBusy(false);
    }
  }

  async function dismiss(id: string) {
    await discardAssistRequest(id);
    setRows(await listAssistRequests());
  }

  return (
    <div className="stack" style={{ gap: '0.25rem' }} data-testid="deferred-prep-queue">
      <div className="row" style={{ flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}>
        <button type="button" disabled={busy} onClick={() => void queue()}>
          Queue production prep for later
        </button>
        <button type="button" className="link" disabled={busy} onClick={() => void refresh()}>
          Check the queue
        </button>
        <span className="muted">
          {summary.queued} queued · {summary.ready} ready to apply · {summary.failed} failed
        </span>
      </div>
      <div className="muted" style={{ fontSize: '0.9rem' }}>
        For a device that cannot reach the box (no Tailscale): the box fills in prep for this book's sentences without it.
      </div>
      {failed.map((row) => (
        <div key={row.id} className="error row" style={{ gap: '0.5rem', alignItems: 'center' }}>
          <span>Queued prep failed: {row.error ?? 'unknown error'}</span>
          <button type="button" className="link" onClick={() => void dismiss(row.id)}>
            Dismiss
          </button>
        </div>
      ))}
      {message ? <div role="status">{message}</div> : null}
    </div>
  );
}
