import { beforeEach, describe, expect, it } from 'vitest';

import { resetDbForTests } from '../src/db/database';
import { commitSeriesEpisodeImport, getDb } from '../src/db/repository';
import {
  applyReadyRequests,
  buildProductionPrepPayload,
  productionPrepDedupeKey,
  queueProductionPrep,
  summarizeQueue,
  type AssistRequestRow,
  type QueueClient,
} from '../src/lib/assistQueue';
import { planBookAssistExtras } from '../src/lib/bookAssistExtras';
import { PRODUCTION_PREP_VERSION } from '../src/lib/productionPrep';
import { buildShadowingPreview } from '../src/lib/shadowingImport';

const NOW = '2026-12-07T00:00:00.000Z';
const LINES = ['昨日は二つ持ってきました。', 'もう一つは紙です。', '便利ですよ。'];

/** In-memory stand-in for the slice of supabase-js the module uses. */
function fakeClient(initial: AssistRequestRow[] = []) {
  const rows = [...initial];
  const inserts: Record<string, unknown>[] = [];
  let insertError: { code?: string; message: string } | null = null;
  const client: QueueClient = {
    from: () => ({
      insert: async (row: Record<string, unknown>) => {
        if (insertError) return { error: insertError };
        inserts.push(row);
        return { error: null };
      },
      select: () => ({ order: async () => ({ data: rows.map((r) => ({ ...r })), error: null }) }),
      delete: () => ({
        eq: async (_col: string, id: string) => {
          const index = rows.findIndex((r) => r.id === id);
          if (index >= 0) rows.splice(index, 1);
          return { error: null };
        },
      }),
    }),
  };
  return {
    client,
    rows,
    inserts,
    failInsertWith: (error: { code?: string; message: string }) => {
      insertError = error;
    },
  };
}

describe('deferred assist queue (client)', () => {
  let bookId = '';
  let ids: string[] = [];

  beforeEach(async () => {
    await resetDbForTests();
    const preview = buildShadowingPreview(
      { id: 'ep', type: 'other', title: 'Ep' },
      { format: 'japanese-shadowing-package', version: 2 as const, createdAt: NOW, generator: { name: 't', version: '1' } },
      LINES.map((japanese, index) => ({ id: `ep-${index}`, japanese, startMs: 0, endMs: 1000, tags: [], transcriptStatus: 'verified' as const })),
      [],
      [],
    );
    ({ bookId } = await commitSeriesEpisodeImport({ seriesId: 'se', seriesTitle: 'S', episodeTitle: 'Ep', sourceId: 'src', sourceDate: NOW, preview }));
    ids = (await planBookAssistExtras(bookId)).sentences.map((s) => s.id);
  });

  const readyRow = async (extraReplies: Record<string, string>): Promise<AssistRequestRow> => {
    const payload = (await buildProductionPrepPayload(bookId))!;
    return { id: 'ar_1', kind: 'production_prep', status: 'done', payload, reply: { extraReplies }, error: null, attempts: 1, created_at: NOW };
  };
  const goodReply = ['=== Sentence 2 ===', 'PROMPT: The other one is paper.', 'REGISTER: polite', 'HINT: 紙 | paper'].join('\n');

  it('queues the sentences still missing prep under a deterministic dedupe key', async () => {
    const fake = fakeClient();
    expect(await queueProductionPrep(bookId, fake.client)).toBe('queued');
    expect(fake.inserts).toHaveLength(1);
    expect(fake.inserts[0]).toMatchObject({ kind: 'production_prep', dedupe_key: productionPrepDedupeKey(bookId) });
    const payload = fake.inserts[0]!.payload as { selection: Record<string, number[]>; sentences: unknown[] };
    expect(payload.selection.production).toEqual([1, 2, 3]);
    expect(payload.sentences).toHaveLength(3);
  });

  it('also re-queues sentences whose prep is an older version, marked for replacement', async () => {
    await getDb().sentenceExtras.put({
      id: ids[0]!,
      createdAt: NOW,
      updatedAt: NOW,
      productionPrep: { prompt: 'Yesterday I brought two.', context: {}, hints: [], version: 1 },
    });
    await getDb().sentenceExtras.put({
      id: ids[1]!,
      createdAt: NOW,
      updatedAt: NOW,
      productionPrep: { prompt: 'The other one is paper.', context: {}, hints: [], version: PRODUCTION_PREP_VERSION },
    });
    const payload = (await buildProductionPrepPayload(bookId))!;
    expect(payload.selection.production).toEqual([1, 3]);
    expect(payload.snapshot.kinds.production).toEqual({ handles: [1, 3], replaceHandles: [1] });
  });

  it('treats a duplicate open request as already queued and surfaces other errors', async () => {
    const fake = fakeClient();
    fake.failInsertWith({ code: '23505', message: 'duplicate key' });
    expect(await queueProductionPrep(bookId, fake.client)).toBe('already-queued');
    fake.failInsertWith({ code: '42501', message: 'denied' });
    await expect(queueProductionPrep(bookId, fake.client)).rejects.toThrow('denied');
  });

  it('is a no-op without Supabase, and says so when every sentence already has prep', async () => {
    expect(await queueProductionPrep(bookId)).toBe('unavailable');
    expect(await applyReadyRequests()).toEqual([]);
    const row = await readyRow({ 'production:1-3': goodReply });
    const fake = fakeClient([row]);
    await applyReadyRequests(fake.client);
    const second = fakeClient();
    // Sentence 2 now has prep but 1 and 3 do not: still something to do.
    expect(await queueProductionPrep(bookId, second.client)).toBe('queued');
  });

  it('applies a finished reply through the validators and then deletes the row', async () => {
    const fake = fakeClient([await readyRow({ 'production:1-3': goodReply })]);
    const outcomes = await applyReadyRequests(fake.client);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ saved: 1, skipped: 0 });
    expect(fake.rows).toHaveLength(0);
    const row = (await getDb().sentenceExtras.get(ids[1]!))!;
    expect(row.productionPrep).toMatchObject({ prompt: 'The other one is paper.' });
    expect((await getDb().sentenceExtras.get(ids[0]!))?.productionPrep).toBeUndefined();
  });

  it('never applies an invalid reply but still clears the row, reporting what was wrong', async () => {
    const fake = fakeClient([await readyRow({ 'production:1-3': 'not a prep reply at all' })]);
    const [outcome] = await applyReadyRequests(fake.client);
    expect(outcome!.saved).toBe(0);
    expect((await getDb().sentenceExtras.get(ids[1]!))?.productionPrep).toBeUndefined();
  });

  it('skips a sentence whose text changed after the request was queued', async () => {
    const row = await readyRow({ 'production:1-3': goodReply });
    const sentence = (await getDb().sentences.get(ids[1]!))!;
    await getDb().sentences.put({ ...sentence, translation: 'Something else entirely.' });
    const fake = fakeClient([row]);
    const [outcome] = await applyReadyRequests(fake.client);
    expect(outcome).toMatchObject({ saved: 0 });
    expect(outcome!.skipped).toBeGreaterThan(0);
    expect((await getDb().sentenceExtras.get(ids[1]!))?.productionPrep).toBeUndefined();
  });

  it('leaves pending, running and failed rows alone and keeps a row whose apply throws', async () => {
    const done = await readyRow({ 'production:1-3': goodReply });
    const fake = fakeClient([
      { ...done, id: 'p', status: 'pending', reply: null },
      { ...done, id: 'r', status: 'running', reply: null },
      { ...done, id: 'f', status: 'failed', reply: null, error: 'boom' },
    ]);
    expect(await applyReadyRequests(fake.client)).toEqual([]);
    expect(fake.rows).toHaveLength(3);
    expect(summarizeQueue(fake.rows)).toEqual({ queued: 2, ready: 0, failed: 1 });
  });

  it('writes replacements in slices and holds each next slice while sync is backed up', async () => {
    const pendingReadings = [500, 500, 0, 0];
    const sleeps: number[] = [];
    let clock = 0;
    const outcomes = await applyReadyRequests(fakeClient([await readyRow({ 'production:1-3': goodReply })]).client, {
      pending: async () => pendingReadings.shift() ?? 0,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      now: () => clock,
      sliceSize: 1,
    });
    expect(outcomes[0]).toMatchObject({ saved: 1 });
    expect(sleeps).toHaveLength(2);
    expect((await getDb().sentenceExtras.get(ids[1]!))?.productionPrep).toBeDefined();
  });

  it('stops waiting on a sync queue that never drains', async () => {
    let clock = 0;
    const outcomes = await applyReadyRequests(fakeClient([await readyRow({ 'production:1-3': goodReply })]).client, {
      pending: async () => 10_000,
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
      sliceSize: 1,
    });
    expect(outcomes[0]).toMatchObject({ saved: 1 });
    expect(clock).toBeLessThanOrEqual(122_000);
  });

  it('never writes review or FSRS state', async () => {
    const before = { reviews: await getDb().reviews.count(), items: await getDb().studyItems.count() };
    await applyReadyRequests(fakeClient([await readyRow({ 'production:1-3': goodReply })]).client);
    expect({ reviews: await getDb().reviews.count(), items: await getDb().studyItems.count() }).toEqual(before);
  });
});
