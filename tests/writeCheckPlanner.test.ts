import { beforeEach, describe, expect, it } from 'vitest';

import { resetDbForTests } from '../src/db/database';
import { addMinutesToTodaySession, addSentencesToBook, createBook, getDb, getSessionPlannerInput } from '../src/db/repository';
import type { Sentence } from '../src/domain/types';
import { createId } from '../src/lib/ids';
import { buildSentenceLessonReport } from '../src/lib/sentenceLessonReport';
import { sessionStepTargetPath } from '../src/lib/sessionPlanner';
import { sessionStepCategory } from '../src/lib/sessionStepCategory';

const DAY = 24 * 60 * 60 * 1000;

function makeSentence(japanese: string): Sentence {
  const timestamp = new Date().toISOString();
  const id = createId('sent');
  return {
    id, normalizedKey: id, japanese, readingOnly: '', inlineReading: '', translation: 'x', targetVocabulary: [],
    vocabularySuggestions: [], sourceReferences: [], conflicts: [], firstOccurrenceIndex: 0, importBatchIds: [],
    createdAt: timestamp, updatedAt: timestamp,
  };
}

describe('Write checks in the plan', () => {
  beforeEach(() => {
    resetDbForTests(`write-check-${createId('db')}`);
  });

  const walk = (sentence: Sentence, bookId: string, daysAgo: number) =>
    getDb().sentenceLearningEvents.put({
      id: createId('sle'), sentenceId: sentence.id, bookId, action: 'walkthrough_completed',
      timestamp: new Date(Date.now() - daysAgo * DAY).toISOString(),
    } as never);
  const prep = (sentence: Sentence, bookId: string) => {
    const now = new Date().toISOString();
    return getDb().sentenceExtras.put({
      id: sentence.id, bookId, createdAt: now, updatedAt: now,
      productionPrep: { prompt: 'It rains today.', context: {}, hints: [{ japanese: '雨', meaning: 'rain' }], version: 1 },
    } as never);
  };

  async function setup() {
    const book = await createBook({ title: 'Write Checks' });
    const due = makeSentence('今日は雨です。');
    const noPrep = makeSentence('明日は晴れです。');
    const justWalked = makeSentence('猫が好きです。');
    const neverWalked = makeSentence('犬が走ります。');
    const unstarted = makeSentence('新しい文です。');
    const extra = [makeSentence('魚を食べます。'), makeSentence('水を飲みます。'), makeSentence('本を読みます。'), makeSentence('歌を歌います。')];
    await getDb().sentences.bulkPut([due, noPrep, justWalked, neverWalked, unstarted, ...extra]);
    await addSentencesToBook(book.id, [due.id, noPrep.id, justWalked.id, neverWalked.id, unstarted.id, ...extra.map((e) => e.id)]);
    // Older walkthroughs use up the per-book Fresh try cap and the Read checks so the due sentence stays free for a Write check.
    for (const sentence of extra) await walk(sentence, book.id, 8);
    await walk(due, book.id, 3);
    await walk(noPrep, book.id, 8);
    await walk(justWalked, book.id, 0);
    for (const sentence of [due, justWalked, neverWalked]) await prep(sentence, book.id);
    return { book, due, noPrep, justWalked, neverWalked };
  }

  it('offers only walked-through sentences that have prep and are due', async () => {
    const { due, noPrep, justWalked, neverWalked } = await setup();
    const input = await getSessionPlannerInput(60);
    const ids = (input.writeCheckCandidates ?? []).map((c) => c.sentenceId);
    expect(ids).toEqual([due.id]);
    expect(ids).not.toContain(noPrep.id);
    expect(ids).not.toContain(justWalked.id);
    expect(ids).not.toContain(neverWalked.id);
    expect(input.writeCheckCandidates![0]!.reason).toMatch(/Walked through 3d ago/);
  });

  it('drafts a two-minute review step that opens the Write route and is not a lesson', async () => {
    const { due } = await setup();
    const session = await addMinutesToTodaySession(60);
    const checks = session.steps.filter((step) => step.writeCheck);
    expect(checks).toHaveLength(1);
    const [step] = checks;
    expect(step).toMatchObject({ bucket: 'review', targetKind: 'sentence_learning', sentenceId: due.id, estimatedMinutes: 2, status: 'pending' });
    expect(step!.label).toMatch(/^Write check:/);
    expect(sessionStepTargetPath(step!)).toBe(`/books/${step!.bookId}/write/${due.id}`);
    expect(sessionStepCategory(step!)).toBe('review');
    expect(buildSentenceLessonReport([], [session]).planned.lessons).toBe(
      session.steps.filter((s) => s.targetKind === 'sentence_learning' && !s.wordCheck && !s.readCheck && !s.writeCheck).length,
    );
    const saved = await getDb().plannerSessions.get(session.id);
    expect(saved!.steps.filter((s) => s.writeCheck)).toHaveLength(1);
  });

  it('interleaves grammar families and avoids the one written last', async () => {
    const book = await createBook({ title: 'Families' });
    const sentences = [makeSentence('雨です。'), makeSentence('雪です。'), makeSentence('風です。')];
    await getDb().sentences.bulkPut(sentences);
    await addSentencesToBook(book.id, sentences.map((s) => s.id));
    const [a1, a2, b1] = sentences as [Sentence, Sentence, Sentence];
    for (const [i, s] of sentences.entries()) {
      await walk(s, book.id, 10 - i); // a1 is the most overdue, then a2, then b1
      await prep(s, book.id);
    }
    const now = new Date().toISOString();
    await getDb().grammarPatterns.bulkPut([
      { id: 'gp-a', canonicalName: 'pattern a', family: 'A', createdAt: now, updatedAt: now },
      { id: 'gp-b', canonicalName: 'pattern b', family: 'B', createdAt: now, updatedAt: now },
    ] as never);
    await getDb().sentenceGrammar.bulkPut([
      { id: 'sg1', sentenceId: a1.id, grammarPatternId: 'gp-a', createdAt: now, updatedAt: now },
      { id: 'sg2', sentenceId: a2.id, grammarPatternId: 'gp-a', createdAt: now, updatedAt: now },
      { id: 'sg3', sentenceId: b1.id, grammarPatternId: 'gp-b', createdAt: now, updatedAt: now },
    ] as never);
    const first = (await getSessionPlannerInput(60)).writeCheckCandidates ?? [];
    expect(first.map((c) => c.sentenceId)).toEqual([a1.id, b1.id, a2.id]);
    expect(first.map((c) => c.family)).toEqual(['A', 'B', 'A']);
  });

  it('stays out of the pool when the learner just wrote it', async () => {
    const { due, book } = await setup();
    await getDb().sentenceLearningEvents.put({
      id: createId('sle'), sentenceId: due.id, bookId: book.id, action: 'production_attempt', outcome: 'got_it',
      timestamp: new Date().toISOString(),
      production: { prepVersion: 1, vocabHintsOpened: 0, grammarLevelOpened: 0, referenceShown: false, tries: 1 },
    } as never);
    const input = await getSessionPlannerInput(60);
    expect(input.writeCheckCandidates ?? []).toEqual([]);
  });
});
