/**
 * Core of the box-side worker for the deferred assist queue (docs/DEFERRED_ASSIST_QUEUE.md). Kept separate from the
 * entry point so tests can drive it with a stubbed Supabase client and `/assist-runs`.
 *
 * One pass: expire old rows, fail rows that ran out of attempts while claimed, claim pending rows, run each through
 * the box's own `/assist-runs` over loopback (so the assistant's one-at-a-time lock is shared with interactive use),
 * and store the raw `extraReplies` on the row. The client validates and applies them; this never touches book data.
 */
import { isOutOfCreditsError } from '../../src/lib/assistChunks';

export const MAX_ATTEMPTS = 3;

export interface QueueRow {
  id: string;
  kind: string;
  attempts: number;
  payload: {
    sentences?: { handle: number; japanese: string; translation: string }[];
    selection?: Record<string, number[]>;
  };
}

/** The slice of the service-role supabase-js client the worker uses. */
export interface WorkerSupabase {
  rpc(fn: 'claim_assist_requests', args: { max_rows: number; stale_after: string }): PromiseLike<{ data: QueueRow[] | null; error: { message: string } | null }>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from(table: 'assist_requests'): any;
}

export interface WorkerDeps {
  supabase: WorkerSupabase;
  fetchImpl?: typeof fetch;
  apiBase: string;
  maxRows?: number;
  pollMs?: number;
  maxWaitMs?: number;
  now?: () => Date;
  log?: (message: string) => void;
}

export interface WorkerSummary {
  claimed: number;
  done: number;
  failed: number;
  requeued: number;
  paused: boolean;
}

interface RunStatus {
  status: 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';
  failure?: string | null;
  extraReplies?: Record<string, string> | null;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runQueueWorker(deps: WorkerDeps): Promise<WorkerSummary> {
  const { supabase, apiBase } = deps;
  const doFetch = deps.fetchImpl ?? fetch;
  const log = deps.log ?? (() => {});
  const maxRows = deps.maxRows ?? 3;
  const pollMs = deps.pollMs ?? 3000;
  const maxWaitMs = deps.maxWaitMs ?? 30 * 60 * 1000;
  const nowIso = (deps.now?.() ?? new Date()).toISOString();
  const table = () => supabase.from('assist_requests');
  const summary: WorkerSummary = { claimed: 0, done: 0, failed: 0, requeued: 0, paused: false };

  // Housekeeping first, so a run with nothing pending still keeps the table tidy.
  await table().delete().lt('expires_at', nowIso);
  await table()
    .update({ status: 'failed', error: 'The box gave up after repeated attempts.', updated_at: nowIso })
    .eq('status', 'running')
    .gte('attempts', MAX_ATTEMPTS)
    .lt('claimed_at', new Date(Date.parse(nowIso) - 10 * 60 * 1000).toISOString());

  const { data, error } = await supabase.rpc('claim_assist_requests', { max_rows: maxRows, stale_after: '10 minutes' });
  if (error) throw new Error(`Could not claim requests: ${error.message}`);
  const rows = data ?? [];
  summary.claimed = rows.length;

  const finish = async (id: string, patch: Record<string, unknown>) => {
    const { error: updateError } = await table().update({ ...patch, updated_at: nowIso }).eq('id', id);
    if (updateError) throw new Error(`Could not update ${id}: ${updateError.message}`);
  };
  const retryOrFail = async (row: QueueRow, reason: string) => {
    if (row.attempts >= MAX_ATTEMPTS) {
      await finish(row.id, { status: 'failed', error: reason.slice(0, 500) });
      summary.failed += 1;
    } else {
      await finish(row.id, { status: 'pending', error: reason.slice(0, 500) });
      summary.requeued += 1;
    }
  };

  for (const row of rows) {
    if (summary.paused) {
      // Out of credits earlier in this pass: hand the claim back without counting an attempt.
      await finish(row.id, { status: 'pending', attempts: Math.max(0, row.attempts - 1) });
      continue;
    }
    const runId = `queue-${row.id}`;
    try {
      if (row.kind !== 'production_prep' || !row.payload.sentences?.length || !row.payload.selection) {
        await finish(row.id, { status: 'failed', error: 'Unsupported or empty request.' });
        summary.failed += 1;
        continue;
      }
      const started = await doFetch(`${apiBase}/assist-runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId, sentences: row.payload.sentences, selection: row.payload.selection, backend: 'auto' }),
      });
      if (!started.ok) throw new Error(`Could not start the assistant run (HTTP ${started.status}).`);
      let status = (await started.json()) as RunStatus;
      const deadline = Date.now() + maxWaitMs;
      while (status.status === 'running') {
        if (Date.now() > deadline) throw new Error('The assistant run timed out.');
        await sleep(pollMs);
        const polled = await doFetch(`${apiBase}/assist-runs/${encodeURIComponent(runId)}`);
        if (!polled.ok) throw new Error(`Assistant status check failed (HTTP ${polled.status}).`);
        status = (await polled.json()) as RunStatus;
      }
      if (status.status === 'done' && status.extraReplies && Object.keys(status.extraReplies).length > 0) {
        await finish(row.id, { status: 'done', reply: { extraReplies: status.extraReplies }, error: null });
        summary.done += 1;
        log(`done ${row.id}`);
      } else {
        const reason = status.failure ?? `The assistant run ended as ${status.status}.`;
        if (isOutOfCreditsError(reason)) {
          summary.paused = true;
          await finish(row.id, { status: 'pending', attempts: Math.max(0, row.attempts - 1), error: reason.slice(0, 500) });
          log('assistant out of credits; pausing this pass');
        } else {
          await retryOrFail(row, reason);
        }
      }
    } catch (failure) {
      await retryOrFail(row, failure instanceof Error ? failure.message : String(failure));
    } finally {
      // Free the box's stored parts; the reply now lives on the row.
      await doFetch(`${apiBase}/assist-runs/${encodeURIComponent(runId)}`, { method: 'DELETE' }).catch(() => undefined);
    }
  }
  return summary;
}
