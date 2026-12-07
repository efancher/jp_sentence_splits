import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PG_TESTS_ENABLED, pgClientFor, resetDatabase, scalar, sql, USER_A, USER_B, type PgClient } from './harness';

const current = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('../../src/sync/supabaseClient', () => ({
  getSupabase: () => current.client,
  isSupabaseConfigured: () => true,
}));

import { getDb, resetDbForTests } from '../../src/db/database';
import {
  beginMiningImport,
  updateSettings,
  ensureGrammarPattern,
  ensureKanji,
  ensureSentenceGrammar,
  ensureVocabularyItem,
  logGlossDecision,
  logSentenceLearningEvent,
  updateMiningImportForJob,
} from '../../src/db/repository';
import { notifySync } from '../../src/db/syncNotify';
import { createId } from '../../src/lib/ids';
import { pushMutations } from '../../src/sync/engine';
import { updateSyncMeta } from '../../src/sync/queue';

/** Simulates one device: a fresh local database signed in as `userId`. */
async function device(userId: string): Promise<PgClient> {
  resetDbForTests(`pg-${createId('db')}`);
  await updateSyncMeta({ userId });
  const pg = pgClientFor(userId);
  current.client = pg.client;
  return pg;
}

type Rows = { data: Array<Record<string, unknown>> | null };

/** Select every row of `table` as the device's user (client is typed `unknown` by the harness). */
async function selectAll(pg: PgClient, table: string): Promise<Rows> {
  return (pg.client as { from: (t: string) => { select: (c: string) => Promise<Rows> } }).from(table).select('*');
}

/** `notifySync` enqueues fire-and-forget; wait until the queue stops growing. */
async function settleQueue(): Promise<void> {
  let last = -1;
  let stable = 0;
  while (stable < 3) {
    await new Promise((r) => setTimeout(r, 25));
    const n = await getDb().syncQueue.count();
    stable = n === last ? stable + 1 : 0;
    last = n;
  }
}

async function pushOnce(): Promise<string | undefined> {
  await settleQueue();
  return pushMutations();
}

async function drain(maxCycles = 5): Promise<(string | undefined)[]> {
  const results: (string | undefined)[] = [];
  for (let i = 0; i < maxCycles; i += 1) {
    results.push(await pushOnce());
    if ((await getDb().syncQueue.count()) === 0) break;
  }
  return results;
}

describe.skipIf(!PG_TESTS_ENABLED)('push against real Postgres + RLS', () => {
  beforeEach(() => {
    resetDatabase();
  });

  it('pushes a whole new word (item + kanji + links) in one cycle, parents before links', async () => {
    await device(USER_A);
    await ensureVocabularyItem('宮本', 'みやもと', { meaning: 'Miyamoto' });

    expect(await pushOnce()).toBeUndefined();

    expect(await getDb().syncQueue.count()).toBe(0);
    expect(scalar('select count(*) from vocabulary_items')).toBe('1');
    expect(scalar('select count(*) from kanji')).toBe('2');
    expect(scalar('select count(*) from vocabulary_kanji')).toBe('2');
  });

  it('pushes a large burst with far fewer requests than rows', async () => {
    const pg = await device(USER_A);
    const words = Array.from({ length: 60 }, (_, i) => `語${String.fromCodePoint(0x4e00 + i)}`);
    for (const word of words) await ensureVocabularyItem(word, 'ごご');

    expect(await pushOnce()).toBeUndefined();

    expect(scalar('select count(*) from vocabulary_items')).toBe('60');
    const rows = 60 + 61 + 120; // items + distinct kanji (語 + 60) + links
    expect(pg.requestCount()).toBeLessThan(rows / 4);
  });

  it('two devices creating the same word converge on one row with one id', async () => {
    await device(USER_A);
    const a = await ensureVocabularyItem('猫', 'ねこ');
    await drain();

    await device(USER_A); // the laptop, which has never seen the phone's row
    const b = await ensureVocabularyItem('猫', 'ねこ');
    expect(b.id).toBe(a.id);
    expect(await drain()).toEqual([undefined]);

    expect(scalar('select count(*) from vocabulary_items')).toBe('1');
    expect(scalar('select count(*) from kanji')).toBe('1');
    expect(scalar('select count(*) from vocabulary_kanji')).toBe('1');
    expect(await getDb().syncQueue.count()).toBe(0);
  });

  it('a second device creating the same grammar pattern + link does not clobber the first copy', async () => {
    await device(USER_A);
    sql(`insert into sentences (id, owner_id, japanese, normalized_key, created_at, updated_at, version) values ('sent_1','${USER_A}','今、犬。','k1',now(),now(),1)`);
    const p = await ensureGrammarPattern('～ている', { shortMeaning: 'phone version' });
    await ensureSentenceGrammar('sent_1', p.id, {});
    await drain();
    sql(`update grammar_patterns set explanation = 'edited on phone' where id = '${p.id}'`);

    await device(USER_A);
    const p2 = await ensureGrammarPattern('～ている', { shortMeaning: 'laptop version' });
    await ensureSentenceGrammar('sent_1', p2.id, {});
    expect(p2.id).toBe(p.id);
    await drain();

    expect(scalar('select count(*) from grammar_patterns')).toBe('1');
    expect(scalar('select count(*) from sentence_grammar')).toBe('1');
    expect(scalar(`select explanation from grammar_patterns where id = '${p.id}'`)).toBe('edited on phone');
    expect((await getDb().grammarPatterns.get(p.id))?.shortMeaning).toBe('phone version');
  });

  it('a device whose book membership twin already exists on the server under another id adopts the server row', async () => {
    // 2026-11-06: two devices attached the same sentence to the same chapter
    // before syncing; the loser retried the chapter uniqueness index forever.
    await device(USER_A);
    sql(`insert into sentences (id, owner_id, japanese, normalized_key, created_at, updated_at, version) values ('sent_1','${USER_A}','今日は晴れです。','k1',now(),now(),1)`);
    sql(`insert into books (id, owner_id, title) values ('book_1','${USER_A}','Slow')`);
    sql(`insert into book_sentences (id, owner_id, book_id, sentence_id, chapter_id, position, status, added_at, created_at, updated_at, version) values ('bs_remote','${USER_A}','book_1','sent_1','chapter_1',7,'unstarted',now(),now(),now(),3)`);

    const local = {
      id: 'bs_local',
      bookId: 'book_1',
      sentenceId: 'sent_1',
      chapterId: 'chapter_1',
      position: 2,
      status: 'unstarted' as const,
      addedAt: new Date().toISOString(),
    };
    await getDb().bookSentences.put(local);
    notifySync('book_sentences', local.id, local);

    expect(await drain()).toEqual([undefined]);

    expect(await getDb().syncQueue.count()).toBe(0);
    expect(scalar('select count(*) from book_sentences')).toBe('1');
    expect(await getDb().bookSentences.get('bs_local')).toBeUndefined();
    expect((await getDb().bookSentences.get('bs_remote'))?.position).toBe(7);
  });

  it('a membership row moved into a series book locally, whose server twin already exists, adopts it and retires the stale copy', async () => {
    // 2026-11-06: a standalone episode book was merged into its series. The phone
    // moved bs_local into the series chapter; the server still had it in the old
    // (deleted) book, and another device had made bs_remote for the new chapter.
    await device(USER_A);
    sql(`insert into sentences (id, owner_id, japanese, normalized_key, created_at, updated_at, version) values ('sent_1','${USER_A}','今日は晴れです。','k1',now(),now(),1)`);
    sql(`insert into books (id, owner_id, title) values ('book_old','${USER_A}','Episode 44'), ('book_series','${USER_A}','Slow')`);
    sql(`insert into book_sentences (id, owner_id, book_id, sentence_id, chapter_id, position, status, added_at, created_at, updated_at, version) values
      ('bs_local','${USER_A}','book_old','sent_1',null,7,'unstarted',now(),now(),now(),2),
      ('bs_remote','${USER_A}','book_series','sent_1','chapter_1',1294,'unstarted',now(),now(),now(),10)`);

    const moved = {
      id: 'bs_local',
      bookId: 'book_series',
      sentenceId: 'sent_1',
      chapterId: 'chapter_1',
      position: 3,
      status: 'unstarted' as const,
      addedAt: new Date().toISOString(),
    };
    await getDb().bookSentences.put(moved);
    notifySync('book_sentences', moved.id, moved);

    await drain();

    expect(await getDb().syncQueue.count()).toBe(0);
    expect(scalar(`select count(*) from book_sentences where book_id = 'book_series' and sentence_id = 'sent_1' and deleted_at is null`)).toBe('1');
    expect(scalar(`select count(*) from book_sentences where id = 'bs_local' and deleted_at is null`)).toBe('0');
    expect(await getDb().bookSentences.get('bs_local')).toBeUndefined();
    expect((await getDb().bookSentences.get('bs_remote'))?.position).toBe(1294);
  });

  it('ids are scoped per user, so two users learning the same kanji do not collide', async () => {
    await device(USER_A);
    const a = await ensureKanji('宮');
    await drain();

    await device(USER_B);
    const b = await ensureKanji('宮');
    expect(b.id).not.toBe(a.id);
    expect(await drain()).toEqual([undefined]);

    expect(scalar('select count(*) from kanji')).toBe('2');
  });

  it('a word deleted on the server (tombstone) can be re-created and pushed again', async () => {
    await device(USER_A);
    const first = await ensureVocabularyItem('犬', 'いぬ');
    await drain();
    sql(`update vocabulary_items set deleted_at = now() where id = '${first.id}'`);

    await device(USER_A);
    const again = await ensureVocabularyItem('犬', 'いぬ');
    expect(again.id).toBe(first.id);
    expect(await drain()).toEqual([undefined]);

    expect(scalar(`select count(*) from vocabulary_items where id = '${first.id}' and deleted_at is null`)).toBe('1');
  });

  it('pushes mining-import tracking, and a second device mining the same episode converges on one row', async () => {
    const episode = 'https://cdn.example.com/staging/2023-9-9/86e5d4fc.mp3';
    await device(USER_A);
    await beginMiningImport({
      sourceId: episode, sourceType: 'podcast', title: 'Episode #64', jobId: 'job-a',
      seriesId: 'podcast-series-abc', seriesUrl: 'https://feeds.example.com/slow', sourceDate: '2023-09-09T00:00:00.000Z',
    });
    expect(await pushOnce()).toBeUndefined();
    await updateMiningImportForJob('job-a', { status: 'committed', bookId: 'book_1', chapterId: 'chapter_1', sentenceCount: 24 });
    expect(await pushOnce()).toBeUndefined();
    expect(scalar(`select status || '|' || series_url || '|' || sentence_count::text from mining_imports`)).toBe(
      'committed|https://feeds.example.com/slow|24',
    );

    // Another device that never pulled the first one's row re-mines the same episode.
    await device(USER_A);
    await beginMiningImport({ sourceId: episode, sourceType: 'podcast', title: 'Episode #64', jobId: 'job-b' });
    await drain();
    expect(scalar(`select count(*) from mining_imports where deleted_at is null`)).toBe('1');
    expect(scalar(`select job_id from mining_imports`)).toBe('job-b');
  });

  it('pushes the grammar-checked marker on a sentence extras row, and plain extras rows still push without it', async () => {
    await device(USER_A);
    const stamp = '2026-10-31T00:00:00.000Z';
    notifySync('sentence_extras', 'sent_plain', { id: 'sent_plain', createdAt: stamp, updatedAt: stamp });
    notifySync('sentence_extras', 'sent_checked', { id: 'sent_checked', grammarChecked: true, createdAt: stamp, updatedAt: stamp });
    expect(await drain()).toEqual([undefined]);
    expect(scalar(`select count(*) from sentence_extras where deleted_at is null`)).toBe('2');
    expect(scalar(`select coalesce(grammar_checked::text, 'null') from sentence_extras where id = 'sent_checked'`)).toBe('true');
    expect(scalar(`select coalesce(grammar_checked::text, 'null') from sentence_extras where id = 'sent_plain'`)).toBe('null');
  });

  it('pushes production prep as jsonb on a sentence extras row', async () => {
    await device(USER_A);
    const stamp = '2026-12-07T00:00:00.000Z';
    const productionPrep = { prompt: 'I go.', context: {}, hints: [{ japanese: '行く', meaning: 'go' }], version: 1 };
    notifySync('sentence_extras', 'sent_prep', { id: 'sent_prep', productionPrep, createdAt: stamp, updatedAt: stamp });
    expect(await drain()).toEqual([undefined]);
    expect(scalar(`select production_prep->>'prompt' from sentence_extras where id = 'sent_prep'`)).toBe('I go.');
  });

  it('keeps mining-import tracking private to its owner', async () => {
    await device(USER_A);
    await beginMiningImport({ sourceId: 'https://cdn.example.com/x.mp3', sourceType: 'youtube', title: 'X', jobId: 'job-a' });
    await drain();

    const other = await device(USER_B);
    const { data } = await (other.client as { from: (t: string) => { select: (c: string) => Promise<{ data: unknown }> } })
      .from('mining_imports')
      .select('id');
    expect(data).toEqual([]);
  });

  it('pushes gloss decisions with routing-evidence links and enforces the help-sequence domain', async () => {
    await device(USER_A);
    await logGlossDecision({
      visitId: 'v1', bookId: 'b1', sentenceId: 'sent_1', skill: 'particle', subskill: 'case', ruleKey: 'particle:を',
      targetText: 'ケーキを', levelShown: 4, firstResponse: 'subject', firstCorrect: false, referenceValue: 'object',
      referenceConfidence: 'settled', hintMaxStep: 2, explanationOpened: false, vocabHelped: true, translationLevel: 0,
      outcome: 'assisted_correct', blocker: 'word', retryOfId: 'gloss_prev', helpSequence: ['word', 'structure'],
      helpBeforeFirstResponse: 0, contentRevision: 'abcd1234', firstResponseMs: 3100,
      helpOffered: ['word_glosses', 'hints'], unaidedChosen: false, glossesAutoOpened: false,
    });
    await logGlossDecision({
      visitId: 'v0', bookId: 'b1', sentenceId: 'sent_1', skill: 'predicate', subskill: 'predicate', ruleKey: 'predicate:last-engine',
      targetText: '食べた。', levelShown: 1, firstCorrect: null, referenceValue: 'c1', referenceConfidence: 'settled',
      hintMaxStep: 0, explanationOpened: false, vocabHelped: false, translationLevel: 3, outcome: 'ungraded',
    });

    expect(await pushOnce()).toBeUndefined();

    expect(scalar(`select retry_of_id || '|' || help_sequence::text || '|' || help_before_first_response || '|' || content_revision || '|' || first_response_ms from gloss_decisions where skill = 'particle'`))
      .toBe('gloss_prev|{word,structure}|0|abcd1234|3100');
    expect(scalar(`select count(*) from gloss_decisions where skill = 'predicate' and retry_of_id is null and help_sequence is null and first_response_ms is null`)).toBe('1');
    expect(scalar(`select help_offered::text || '|' || unaided_chosen || '|' || glosses_auto_opened from gloss_decisions where skill = 'particle'`))
      .toBe('{word_glosses,hints}|false|false');
    expect(scalar(`select count(*) from gloss_decisions where skill = 'predicate' and help_offered is null and unaided_chosen is null`)).toBe('1');
    expect(() => sql(`update gloss_decisions set help_sequence = array['telepathy'] where skill = 'particle'`)).toThrow();
    expect(() => sql(`update gloss_decisions set help_offered = array['telepathy'] where skill = 'particle'`)).toThrow();
  });

  it('pushes a phrase shadow with its span and Close outcome, and still rejects an unknown action or outcome', async () => {
    await device(USER_A);
    await logSentenceLearningEvent({
      id: 'sl_phrase_1', visitId: 'v1', action: 'phrase_shadow', bookId: 'b1', sentenceId: 'sent_1',
      target: { kind: 'expression', key: 'phrase-shadow:w1', label: '寝ています' },
      outcome: 'close', assessmentSource: 'self', rangeStartMs: 500, rangeEndMs: 1600,
    });

    expect(await pushOnce()).toBeUndefined();

    expect(scalar(`select action || '|' || outcome || '|' || range_start_ms || '|' || range_end_ms || '|' || target_label from sentence_learning_events where id = 'sl_phrase_1'`))
      .toBe('phrase_shadow|close|500|1600|寝ています');
    expect(() => sql(`update sentence_learning_events set outcome = 'perfect' where id = 'sl_phrase_1'`)).toThrow();
    expect(() => sql(`update sentence_learning_events set action = 'bogus' where id = 'sl_phrase_1'`)).toThrow();
    expect(() => sql(`update sentence_learning_events set range_start_ms = -1 where id = 'sl_phrase_1'`)).toThrow();
  });

  it('pushes a reader follow-up offer with no outcome', async () => {
    await device(USER_A);
    await logSentenceLearningEvent({
      id: 'sl_offer_1', visitId: 'v1', action: 'follow_up_offer', bookId: 'b1', sentenceId: 'sent_1',
      target: { kind: 'expression', key: 'followup:tiles:random', label: 'listening' },
    });

    expect(await pushOnce()).toBeUndefined();

    expect(scalar(`select action || '|' || target_key || '|' || target_label || '|' || coalesce(outcome, 'none') from sentence_learning_events where id = 'sl_offer_1'`))
      .toBe('follow_up_offer|followup:tiles:random|listening|none');
  });

  it('a link to a pattern that exists nowhere is dropped without blocking the rest of the queue', async () => {
    await device(USER_A);
    sql(`insert into sentences (id, owner_id, japanese, normalized_key, created_at, updated_at, version) values ('sent_1','${USER_A}','今、犬。','k1',now(),now(),1)`);
    const p = await ensureGrammarPattern('～ている', {});
    await ensureSentenceGrammar('sent_1', p.id, {});
    await ensureKanji('犬');
    // the pattern vanishes locally before it was ever pushed (the 2026-09-19 orphan)
    await getDb().grammarPatterns.delete(p.id);
    await getDb().syncQueue.where('entity').equals('grammar_patterns').delete();

    await drain();

    expect(await getDb().syncQueue.count()).toBe(0);
    expect(scalar('select count(*) from kanji')).toBe('1');
    expect(scalar('select count(*) from sentence_grammar')).toBe('0');
  });
});

describe.skipIf(!PG_TESTS_ENABLED)('settings row against real Postgres + RLS', () => {
  beforeEach(() => {
    resetDatabase();
  });

  it('pushes one owner-scoped row carrying only the synced subset; other users cannot see it', async () => {
    const a = await device(USER_A);
    await updateSettings({ theme: 'dark', iPlusOneStrict: false });
    expect(await pushOnce()).toBeUndefined();

    const { data: aRows } = await selectAll(a, 'settings');
    expect(aRows).toHaveLength(1);
    const data = aRows![0].data as Record<string, unknown>;
    expect(data.iPlusOneStrict).toBe(false);
    expect(data.theme).toBeUndefined();
    expect(aRows![0].id).toBe('settings');

    const b = await device(USER_B);
    const { data: bRows } = await selectAll(b, 'settings');
    expect(bRows).toHaveLength(0);
    expect(scalar('select count(*) from settings')).toBe('1');

    // Second owner writes its own row — the composite key allows id='settings' twice.
    await updateSettings({ dailyBudgetMinutes: 20 });
    expect(await pushOnce()).toBeUndefined();
    expect(scalar('select count(*) from settings')).toBe('2');
  });

  it('per-device-only changes never reach the server', async () => {
    await device(USER_A);
    await updateSettings({ quietMode: true });
    await updateSettings({ theme: 'dark' });
    expect(await getDb().syncQueue.count()).toBe(0);
    expect(await pushOnce()).toBeUndefined();
    expect(scalar('select count(*) from settings')).toBe('0');
  });
});
