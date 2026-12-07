import { describe, expect, it } from 'vitest';

import { MAX_ATTEMPTS, runQueueWorker, type QueueRow, type WorkerSupabase } from '../scripts/lib/assistQueueWorker';

const payload = {
  sentences: [{ handle: 1, japanese: '便利ですよ。', translation: "It's handy." }],
  selection: { production: [1] },
};
const row = (id: string, attempts = 1): QueueRow => ({ id, kind: 'production_prep', attempts, payload });

function stubSupabase(claimed: QueueRow[]) {
  const updates: { id?: string; patch: Record<string, unknown> }[] = [];
  const deletes: string[] = [];
  const supabase: WorkerSupabase = {
    rpc: async () => ({ data: claimed, error: null }),
    from: () => ({
      delete: () => ({ lt: async (col: string) => (deletes.push(col), { error: null }) }),
      update: (patch: Record<string, unknown>) => {
        const chain = {
          eq: (col: string, value: string) => {
            if (col === 'id') {
              updates.push({ id: value, patch });
              return Promise.resolve({ error: null });
            }
            return chain;
          },
          gte: () => chain,
          lt: () => Promise.resolve({ error: null }),
        };
        return chain;
      },
    }),
  };
  return { supabase, updates, deletes };
}

function stubApi(runs: Array<{ status: string; failure?: string; extraReplies?: Record<string, string> }>) {
  const calls: string[] = [];
  let i = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url.replace('http://box', '')}`);
    if (init?.method === 'DELETE') return new Response('{}');
    const body = runs[Math.min(i, runs.length - 1)]!;
    if (init?.method === 'POST' || calls.filter((c) => c.startsWith('GET')).length > 0) i += 1;
    return new Response(JSON.stringify(body));
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe('assist queue worker', () => {
  const base = { apiBase: 'http://box', pollMs: 1 };

  it('stores the raw replies on a finished run and discards the run', async () => {
    const { supabase, updates } = stubSupabase([row('a')]);
    const { fetchImpl, calls } = stubApi([{ status: 'running' }, { status: 'done', extraReplies: { 'production:1-1': 'reply' } }]);
    const summary = await runQueueWorker({ ...base, supabase, fetchImpl });
    expect(summary).toMatchObject({ claimed: 1, done: 1, failed: 0 });
    expect(updates).toEqual([{ id: 'a', patch: expect.objectContaining({ status: 'done', reply: { extraReplies: { 'production:1-1': 'reply' } } }) }]);
    expect(calls[0]).toBe('POST /assist-runs');
    expect(calls.at(-1)).toBe('DELETE /assist-runs/queue-a');
  });

  it('returns a failed run to pending until attempts run out, then fails it with the reason', async () => {
    const first = stubSupabase([row('a', 1)]);
    await runQueueWorker({ ...base, supabase: first.supabase, fetchImpl: stubApi([{ status: 'failed', failure: 'bad reply' }]).fetchImpl });
    expect(first.updates[0]!.patch).toMatchObject({ status: 'pending', error: 'bad reply' });

    const last = stubSupabase([row('a', MAX_ATTEMPTS)]);
    const summary = await runQueueWorker({ ...base, supabase: last.supabase, fetchImpl: stubApi([{ status: 'failed', failure: 'bad reply' }]).fetchImpl });
    expect(last.updates[0]!.patch).toMatchObject({ status: 'failed', error: 'bad reply' });
    expect(summary.failed).toBe(1);
  });

  it('pauses on out-of-credits without spending an attempt and hands back the rest unclaimed', async () => {
    const { supabase, updates } = stubSupabase([row('a', 2), row('b', 1)]);
    const { fetchImpl } = stubApi([{ status: 'failed', failure: 'Credit balance is too low' }]);
    const summary = await runQueueWorker({ ...base, supabase, fetchImpl });
    expect(summary.paused).toBe(true);
    expect(updates[0]).toMatchObject({ id: 'a', patch: { status: 'pending', attempts: 1 } });
    expect(updates[1]).toMatchObject({ id: 'b', patch: { status: 'pending', attempts: 0 } });
  });

  it('does nothing but housekeeping when the queue is empty', async () => {
    const { supabase, updates, deletes } = stubSupabase([]);
    const { fetchImpl, calls } = stubApi([{ status: 'done' }]);
    expect(await runQueueWorker({ ...base, supabase, fetchImpl })).toMatchObject({ claimed: 0 });
    expect(calls).toEqual([]);
    expect(updates).toEqual([]);
    expect(deletes).toEqual(['expires_at']);
  });

  it('fails a request it cannot run instead of looping on it', async () => {
    const empty: QueueRow = { id: 'x', kind: 'production_judge', attempts: 1, payload: {} };
    const { supabase, updates } = stubSupabase([empty]);
    await runQueueWorker({ ...base, supabase, fetchImpl: stubApi([{ status: 'done' }]).fetchImpl });
    expect(updates[0]!.patch).toMatchObject({ status: 'failed' });
  });
});
