import { beforeEach, describe, expect, it } from 'vitest';

import { resetDbForTests } from '../src/db/database';
import {
  addSentencesToBook,
  confirmSentenceVocabulary,
  createBook,
  getDb,
  getSessionPlannerInput,
  logChunkChainSummary,
  logPhraseShadow,
  setWordMarked,
  setBookSentenceStatus,
  updateSettings,
} from '../src/db/repository';
import type { Sentence } from '../src/domain/types';
import { ALIGNMENT_VERSION } from '../src/lib/analysisApi';
import { createId } from '../src/lib/ids';
import {
  isPhraseRange,
  phraseShadowTargetKey,
  phraseShadowWordIds,
  phraseShadowsBySentence,
  sentencesNeedingPhraseWork,
  phraseCharRange,
  phraseTextFromAlignment,
  dropLeadingParticles,
  snapRangeToWordBoundaries,
  wordIdsInPhrase,
} from '../src/lib/phraseShadow';
import { buildWordEvidence } from '../src/lib/wordEvidence';
import { remoteToSentenceLearningEvent, sentenceLearningEventToRemote } from '../src/sync/mappers';

const words = [
  { text: '猫', start: 0, end: 0.4 },
  { text: 'が', start: 0.4, end: 0.5 },
  { text: '寝て', start: 0.5, end: 1.0 },
  { text: 'います', start: 1.0, end: 1.6 },
];

describe('phrase shadow helpers', () => {
  it('locates the marked span in the sentence by token offsets, not the first matching text', () => {
    // 猫が寝て猫が: the second 猫が must be marked, not the first.
    const repeated = [
      { text: '猫', start: 0, end: 0.4 },
      { text: 'が', start: 0.4, end: 0.5 },
      { text: '寝て', start: 0.5, end: 1.0 },
      { text: '猫', start: 1.0, end: 1.4 },
      { text: 'が', start: 1.4, end: 1.5 },
    ];
    expect(phraseCharRange(repeated, '猫が寝て猫が', { startMs: 1000, endMs: 1500 })).toEqual({ start: 4, end: 6 });
    expect(phraseCharRange(words, '猫が寝ています。', { startMs: 450, endMs: 1650 })).toEqual({ start: 2, end: 7 });
    expect(phraseCharRange(words, '猫が寝ています。', { startMs: 5000, endMs: 6000 })).toBeNull();
  });

  it('accepts a real sub-span and rejects slivers and the whole clip', () => {
    expect(isPhraseRange({ startMs: 500, endMs: 1600 }, 2000)).toBe(true);
    expect(isPhraseRange({ startMs: 500, endMs: 650 }, 2000)).toBe(false);
    expect(isPhraseRange({ startMs: 0, endMs: 1900 }, 2000)).toBe(false);
    expect(isPhraseRange(null, 2000)).toBe(false);
  });

  it('takes the aligned words that sit mostly inside the span', () => {
    expect(phraseTextFromAlignment(words, { startMs: 450, endMs: 1650 })).toBe('寝ています');
    // A word clipped to less than half its length is left out.
    expect(phraseTextFromAlignment(words, { startMs: 800, endMs: 1650 })).toBe('います');
  });

  it('leaves aligner silence tokens out of the text', () => {
    const withSilence = [
      { text: 'サイト', start: 0, end: 0.6 },
      { text: 'に', start: 0.6, end: 0.7 },
      { text: '<eps>', start: 0.7, end: 1.5 },
    ];
    expect(phraseTextFromAlignment(withSilence, { startMs: 0, endMs: 1500 })).toBe('サイトに');
  });

  it('marks a word the aligner could not place instead of dropping it silently', () => {
    const withUnknown = [
      { text: '今回', start: 0.32, end: 1.3 },
      { text: '<eps>', start: 1.3, end: 1.89 },
      { text: '<unk>', start: 1.89, end: 2.89 },
      { text: 'の', start: 3.25, end: 4.42 },
    ];
    expect(phraseTextFromAlignment(withUnknown, { startMs: 320, endMs: 4420 })).toBe('今回…の');
  });

  it('fills a word the aligner could not place from the sentence text', () => {
    const japanese = '今回、30回目のエピソードは、日本の春の行事について話します。';
    const aligned = [
      { text: '<eps>', start: 0, end: 0.32 },
      { text: '今回', start: 0.32, end: 1.3 },
      { text: '<eps>', start: 1.3, end: 1.89 },
      { text: '<unk>', start: 1.89, end: 2.89 },
      { text: '<eps>', start: 2.89, end: 3.25 },
      { text: 'の', start: 3.25, end: 4.42 },
      { text: 'エピソード', start: 4.83, end: 6.31 },
    ];
    expect(phraseTextFromAlignment(aligned, { startMs: 320, endMs: 4420 }, japanese)).toBe('今回、30回目の');
    // Without the sentence there is nothing to fill from, so the gap is marked.
    expect(phraseTextFromAlignment(aligned, { startMs: 320, endMs: 4420 })).toBe('今回…の');
    // A neighbour that is not in the sentence leaves the gap marked rather than guessing.
    expect(phraseTextFromAlignment(aligned, { startMs: 320, endMs: 4420 }, '全然ちがう文です')).toBe('今回…の');
  });

  it('finds the vocabulary whose surface sits inside the phrase', () => {
    const links = [
      { vocabularyItemId: 'v-cat', surfaceForm: '猫' },
      { vocabularyItemId: 'v-sleep', surfaceForm: '寝て' },
      { vocabularyItemId: 'v-none' },
    ];
    expect(wordIdsInPhrase('寝ています', links)).toEqual(['v-sleep']);
    expect(wordIdsInPhrase('', links)).toEqual([]);
    expect(phraseShadowWordIds(phraseShadowTargetKey(['a', 'b']))).toEqual(['a', 'b']);
    expect(phraseShadowWordIds('vocab:a')).toEqual([]);
  });

  it('groups phrase passes per sentence in order and ignores other events', () => {
    const grouped = phraseShadowsBySentence([
      { action: 'phrase_shadow', sentenceId: 's', timestamp: '2026-11-03T10:00:00Z', outcome: 'got_it', rangeStartMs: 1, rangeEndMs: 2 },
      { action: 'phrase_shadow', sentenceId: 's', timestamp: '2026-11-03T09:00:00Z', outcome: 'needed_help', rangeStartMs: 1, rangeEndMs: 2 },
      { action: 'gist_check', sentenceId: 's', timestamp: '2026-11-03T08:00:00Z', outcome: 'got_it' },
    ]);
    expect(grouped.get('s')?.map((p) => p.outcome)).toEqual(['needed_help', 'got_it']);
  });

  it('flags sentences whose latest phrase pass was not Got it', () => {
    const e = (sentenceId: string, timestamp: string, outcome: 'got_it' | 'close' | 'needed_help') => ({
      action: 'phrase_shadow' as const, sentenceId, timestamp, outcome, rangeStartMs: 1, rangeEndMs: 2,
    });
    const needing = sentencesNeedingPhraseWork([
      e('recovered', '2026-11-03T09:00:00Z', 'needed_help'),
      e('recovered', '2026-11-03T10:00:00Z', 'got_it'),
      e('struggling', '2026-11-03T09:00:00Z', 'got_it'),
      e('struggling', '2026-11-03T10:00:00Z', 'close'),
      e('missed', '2026-11-03T10:00:00Z', 'needed_help'),
    ]);
    expect([...needing].sort()).toEqual(['missed', 'struggling']);
  });
});

describe('phrase shadow evidence and sync', () => {
  const ts = '2026-11-03T10:00:00.000Z';
  const at = Date.parse(ts);
  const event = (outcome: 'got_it' | 'close' | 'needed_help') => ({
    action: 'phrase_shadow' as const,
    sentenceId: 's1',
    timestamp: ts,
    outcome,
    target: { kind: 'expression' as const, key: phraseShadowTargetKey(['w1', 'w2']), label: '寝ています' },
  });

  it('credits only the words in the phrase, and stays neutral on Close', () => {
    const base = { studyItems: [], reviews: [], wordsBySentence: new Map([['s1', ['w1', 'w2', 'w3']]]) };
    const got = buildWordEvidence({ ...base, learningEvents: [event('got_it')] });
    expect(got.get('w1')).toEqual([{ wordId: 'w1', facet: 'reading', kind: 'recognition', at, success: true }]);
    expect(got.has('w3')).toBe(false);
    const miss = buildWordEvidence({ ...base, learningEvents: [event('needed_help')] });
    expect(miss.get('w2')?.[0]).toMatchObject({ success: false });
    expect(buildWordEvidence({ ...base, learningEvents: [event('close')] }).size).toBe(0);
  });

  it('round-trips the span and the Close outcome through the remote mapper', () => {
    const full = {
      id: 'e1', timestamp: ts, visitId: 'v', action: 'phrase_shadow' as const, bookId: 'b', sentenceId: 's',
      target: { kind: 'expression' as const, key: phraseShadowTargetKey(['w1']), label: '寝ています' },
      outcome: 'close' as const, assessmentSource: 'self' as const, rangeStartMs: 500, rangeEndMs: 1600,
    };
    const remote = sentenceLearningEventToRemote(full, 'owner', 1);
    expect(remote).toMatchObject({ range_start_ms: 500, range_end_ms: 1600, outcome: 'close' });
    expect(remoteToSentenceLearningEvent(remote)).toEqual(full);
  });
});

function makeSentence(japanese: string): Sentence {
  const timestamp = new Date().toISOString();
  const id = createId('sent');
  return {
    id, normalizedKey: id, japanese, readingOnly: '', inlineReading: '', translation: 'x', targetVocabulary: [],
    vocabularySuggestions: [], sourceReferences: [], conflicts: [], firstOccurrenceIndex: 0, importBatchIds: [],
    createdAt: timestamp, updatedAt: timestamp,
  };
}

describe('logPhraseShadow and the shadowing pause', () => {
  beforeEach(() => {
    resetDbForTests(`phrase-shadow-${createId('db')}`);
  });

  async function shadowReadySentence(book: { id: string }, japanese: string) {
    const db = getDb();
    const sentence = makeSentence(japanese);
    await db.sentences.put(sentence);
    await addSentencesToBook(book.id, [sentence.id]);
    await setBookSentenceStatus(book.id, sentence.id, 'in_progress');
    await confirmSentenceVocabulary(sentence.id, []);
    const audioId = `audio-${sentence.id}`;
    await db.sentenceAudio.add({
      id: audioId, sentenceId: sentence.id, sourceId: 'source-1', sourceSentenceId: `src-${sentence.id}`,
      sourceTitle: 'Test Source', mimeType: 'audio/mp3', durationMs: 2000, startMs: 0, endMs: 2000,
      blob: new Blob(['fake audio bytes'], { type: 'audio/mp3' }), importedAt: new Date().toISOString(),
    });
    return { sentence, audioId };
  }

  it('logs a self-rated event with the span, text and credited words, and no Review', async () => {
    const book = await createBook({ title: 'Phrases' });
    const { sentence, audioId } = await shadowReadySentence(book, '猫が寝ています。');
    const db = getDb();
    await db.referenceAlignments.put({
      id: audioId, alignmentVersion: 1, computedAt: new Date().toISOString(),
      result: { durationSeconds: 2, words: words.map((w) => ({ ...w, phones: [] })) },
    });
    await db.sentenceVocabulary.put({
      id: 'sv1', sentenceId: sentence.id, vocabularyItemId: 'v-sleep', surfaceForm: '寝て',
    } as never);

    const logged = await logPhraseShadow({
      bookId: book.id, sentenceId: sentence.id, sentenceAudioId: audioId, clipDurationMs: 2000,
      range: { startMs: 450, endMs: 1650 }, outcome: 'close',
    });
    expect(logged).toMatchObject({
      action: 'phrase_shadow', outcome: 'close', assessmentSource: 'self', rangeStartMs: 450, rangeEndMs: 1650,
      target: { label: '寝ています', key: phraseShadowTargetKey(['v-sleep']) },
    });
    expect(await db.sentenceLearningEvents.count()).toBe(1);
    expect(await db.reviews.count()).toBe(0);
  });

  it('credits an unlinked content word only when the learner confirms tracking it: bare item, no link, no card', async () => {
    const book = await createBook({ title: 'Phrases' });
    const { sentence, audioId } = await shadowReadySentence(book, '猫が寝ています。');
    const db = getDb();
    await db.sentences.update(sentence.id, {
      vocabularySuggestions: [
        { id: 't1', surface: '寝て', start: 2, end: 4, expression: '寝る', reading: 'ねる', pos: '動詞/一般', english: 'to sleep', source: 'morphology', selectedByDefault: true },
        { id: 't2', surface: 'います', start: 4, end: 7, expression: 'いる', reading: 'いる', pos: '動詞/非自立可能', source: 'morphology', selectedByDefault: false },
      ],
    });
    await db.referenceAlignments.put({
      id: audioId, alignmentVersion: 1, computedAt: new Date().toISOString(),
      result: { durationSeconds: 2, words: words.map((w) => ({ ...w, phones: [] })) },
    });

    const declined = await logPhraseShadow({
      bookId: book.id, sentenceId: sentence.id, sentenceAudioId: audioId, clipDurationMs: 2000,
      range: { startMs: 450, endMs: 1650 }, outcome: 'got_it',
    });
    expect(phraseShadowWordIds(declined?.target?.key)).toEqual([]);
    expect(await db.vocabularyItems.count()).toBe(0);

    const logged = await logPhraseShadow({
      bookId: book.id, sentenceId: sentence.id, sentenceAudioId: audioId, clipDurationMs: 2000,
      range: { startMs: 450, endMs: 1650 }, outcome: 'got_it', trackSurfaces: ['寝て'],
    });
    const credited = phraseShadowWordIds(logged?.target?.key);
    expect(credited).toHaveLength(1);
    expect(await db.vocabularyItems.get(credited[0])).toMatchObject({ expression: '寝る', reading: 'ねる' });
    expect(await db.sentenceVocabulary.count()).toBe(0);
    expect(await db.studyItems.count()).toBe(0);
  });

  it('the chain summary also credits an unlinked word only when tracking was confirmed', async () => {
    const book = await createBook({ title: 'Phrases' });
    const { sentence } = await shadowReadySentence(book, '猫が寝ています。');
    const db = getDb();
    await db.sentences.update(sentence.id, {
      vocabularySuggestions: [
        { id: 't1', surface: '寝て', start: 2, end: 4, expression: '寝る', reading: 'ねる', pos: '動詞/一般', english: 'to sleep', source: 'morphology', selectedByDefault: true },
      ],
    });
    const base = { bookId: book.id, sentenceId: sentence.id, range: { startMs: 0, endMs: 2000 }, text: '猫が寝ています', visitId: 'chain1' };
    expect(phraseShadowWordIds((await logChunkChainSummary(base)).target?.key)).toEqual([]);
    expect(await db.vocabularyItems.count()).toBe(0);
    const tracked = await logChunkChainSummary({ ...base, trackSurfaces: ['寝て'] });
    expect(phraseShadowWordIds(tracked.target?.key)).toHaveLength(1);
    expect(await db.sentenceVocabulary.count()).toBe(0);
  });

  it('still logs without a cached alignment, and refuses a whole-clip span', async () => {
    const book = await createBook({ title: 'Phrases' });
    const { sentence, audioId } = await shadowReadySentence(book, '猫が寝ています。');
    const input = { bookId: book.id, sentenceId: sentence.id, sentenceAudioId: audioId, clipDurationMs: 2000, outcome: 'got_it' as const };
    const noText = await logPhraseShadow({ ...input, range: { startMs: 500, endMs: 1200 } });
    expect(noText?.target).toEqual({ kind: 'expression', key: phraseShadowTargetKey([]), label: '' });
    expect(await logPhraseShadow({ ...input, range: { startMs: 0, endMs: 2000 } })).toBeNull();
  });

  it('does not count as a whole-sentence shadowing attempt', async () => {
    const book = await createBook({ title: 'Phrases' });
    const { sentence, audioId } = await shadowReadySentence(book, '猫が寝ています。');
    await logPhraseShadow({
      bookId: book.id, sentenceId: sentence.id, sentenceAudioId: audioId, clipDurationMs: 2000,
      range: { startMs: 500, endMs: 1200 }, outcome: 'got_it',
    });
    expect(await getDb().attempts.count()).toBe(0);
  });

  it('pausing sentence shadowing turns the planner shadow candidates into phrase shadows', async () => {
    const book = await createBook({ title: 'Pause' });
    const { sentence } = await shadowReadySentence(book, '今日は雨です。');
    const before = await getSessionPlannerInput(60);
    expect(before.shadowCandidates.map((c) => c.sentenceId)).toContain(sentence.id);
    expect(before.shadowCandidates.some((c) => c.phrase)).toBe(false);

    await updateSettings({ sentenceShadowingPaused: true });
    const during = await getSessionPlannerInput(60);
    expect(during.shadowCandidates.map((c) => c.sentenceId)).toContain(sentence.id);
    expect(during.shadowCandidates.every((c) => c.phrase === true)).toBe(true);

    await updateSettings({ sentenceShadowingPaused: false });
    const after = await getSessionPlannerInput(60);
    expect(after.shadowCandidates.map((c) => c.sentenceId)).toContain(sentence.id);
    expect(after.shadowCandidates.some((c) => c.phrase)).toBe(false);
  });

  it('a phrase step names its suggested phrase once the clip is aligned, and falls back to the sentence before that', async () => {
    // Default sentence-led flow: a completed walkthrough is what makes a sentence ready to shadow.
    await updateSettings({ sentenceShadowingPaused: true });
    const book = await createBook({ title: 'Named' });
    const { sentence, audioId } = await shadowReadySentence(book, '猫が寝ています。');
    const db = getDb();
    const stamp = new Date().toISOString();
    await db.sentenceLearningEvents.put({
      id: createId('sle'), visitId: 'v', action: 'walkthrough_completed', bookId: book.id, sentenceId: sentence.id, timestamp: stamp,
    });
    await db.vocabularyItems.put({ id: 'v-sleep', expression: '寝る', reading: 'ねる', createdAt: stamp, updatedAt: stamp } as never);
    await db.sentenceVocabulary.put({ id: 'sv-sleep', sentenceId: sentence.id, vocabularyItemId: 'v-sleep', surfaceForm: '寝て' } as never);

    const unaligned = await getSessionPlannerInput(60);
    expect(unaligned.shadowCandidates.find((c) => c.sentenceId === sentence.id)?.phraseText).toBeUndefined();

    await db.referenceAlignments.put({
      id: audioId, alignmentVersion: ALIGNMENT_VERSION, computedAt: stamp,
      result: { durationSeconds: 2, words: words.map((w) => ({ ...w, phones: [] })) },
    });
    const aligned = await getSessionPlannerInput(60);
    expect(aligned.shadowCandidates.find((c) => c.sentenceId === sentence.id)?.phraseText).toContain('寝て');
  });

  it('a marked word pulls its sentences ahead and is the suggested phrase', async () => {
    await updateSettings({ sentenceShadowingPaused: true });
    const book = await createBook({ title: 'Marked' });
    const plain = await shadowReadySentence(book, '雨が降っています。');
    const target = await shadowReadySentence(book, '猫が寝ています。');
    const db = getDb();
    await db.sentences.update(target.sentence.id, {
      vocabularySuggestions: [
        { id: 't1', surface: '寝て', start: 2, end: 4, expression: '寝る', reading: 'ねる', pos: '動詞/一般', source: 'morphology', selectedByDefault: true },
      ],
    });
    await db.referenceAlignments.put({
      id: target.audioId, alignmentVersion: ALIGNMENT_VERSION, computedAt: new Date().toISOString(),
      result: { durationSeconds: 2, words: words.map((w) => ({ ...w, phones: [] })) },
    });
    // The plain sentence has fewer attempts, so it would normally lead.
    await db.attempts.add({ id: 'att1', sentenceId: target.sentence.id, createdAt: '2026-01-01T00:00:00.000Z' } as never);
    const before = (await getSessionPlannerInput(60)).shadowCandidates.map((c) => c.sentenceId);
    expect(before[0]).toBe(plain.sentence.id);

    await setWordMarked({ bookId: book.id, sentenceId: plain.sentence.id, surface: '寝て', marked: true, visitId: 'v1' });
    const after = (await getSessionPlannerInput(60)).shadowCandidates;
    expect(after[0]).toMatchObject({ sentenceId: target.sentence.id });
    expect(after[0].reason).toContain('寝て');
    expect(after[0].phraseText).toContain('寝て');
    // The mark credits no word and is not a phrase-shadow attempt.
    expect(await db.reviews.count()).toBe(0);
  });

  it('a phrase step becomes a chunk chain when the cached alignment plans one', async () => {
    await updateSettings({ sentenceShadowingPaused: true });
    const book = await createBook({ title: 'Chain' });
    const pieces: [string, string][] = [
      ['私', '名詞/普通名詞'], ['は', '助詞/係助詞'], ['昨日', '名詞/普通名詞'], ['、', '補助記号/読点'],
      ['友達', '名詞/普通名詞'], ['と', '助詞/格助詞'], ['駅', '名詞/普通名詞'], ['で', '助詞/格助詞'],
      ['映画', '名詞/普通名詞'], ['を', '助詞/格助詞'], ['見', '動詞/一般'], ['まし', '助動詞'], ['た', '助動詞'], ['。', '補助記号/句点'],
    ];
    const { sentence, audioId } = await shadowReadySentence(book, pieces.map((p) => p[0]).join(''));
    const db = getDb();
    let cursor = 0;
    const vocabularySuggestions = pieces.map(([surface, pos], i) => {
      const token = { id: `t${i}`, surface, start: cursor, end: cursor + surface.length, expression: surface, reading: surface, pos, source: 'morphology', selectedByDefault: false };
      cursor += surface.length;
      return token;
    });
    await db.sentences.update(sentence.id, { vocabularySuggestions } as never);
    await db.sentenceAudio.update(audioId, { durationMs: 5400, endMs: 5400 });
    const stamp = new Date().toISOString();
    await db.sentenceLearningEvents.put({
      id: createId('sle'), visitId: 'v', action: 'walkthrough_completed', bookId: book.id, sentenceId: sentence.id, timestamp: stamp,
    });
    expect((await getSessionPlannerInput(60)).shadowCandidates.find((c) => c.sentenceId === sentence.id)?.chunkChain).toBeUndefined();

    const timed = [
      ['私', 0, 0.4], ['は', 0.4, 0.6], ['昨日', 0.8, 1.6], ['友達', 1.8, 2.4], ['と', 2.4, 2.6], ['駅', 2.8, 3.2],
      ['で', 3.2, 3.4], ['映画', 3.6, 4.2], ['を', 4.2, 4.4], ['見', 4.6, 4.8], ['まし', 4.8, 5.2], ['た', 5.2, 5.4],
    ] as const;
    await db.referenceAlignments.put({
      id: audioId, alignmentVersion: ALIGNMENT_VERSION, computedAt: stamp,
      result: { durationSeconds: 5.4, words: timed.map(([text, start, end]) => ({ text, start, end, phones: [] })) },
    });
    const candidate = (await getSessionPlannerInput(60)).shadowCandidates.find((c) => c.sentenceId === sentence.id);
    expect(candidate).toMatchObject({ phrase: true, chunkChain: true });
  });
});

describe('snapRangeToWordBoundaries', () => {
  const sentence = '日本で食べログという';
  const tokens = [
    { text: '日本', start: 0, end: 0.4 },
    { text: 'で', start: 0.4, end: 0.5 },
    { text: '食べ', start: 0.5, end: 0.9 },
    { text: 'ログ', start: 0.9, end: 1.3 },
    { text: 'という', start: 1.3, end: 1.8 },
  ];
  const spans = [
    { start: 0, end: 2 },
    { start: 2, end: 3 },
    { start: 3, end: 7 },
    { start: 7, end: 10 },
  ];

  it('widens an end that lands inside a word to the word end', () => {
    expect(snapRangeToWordBoundaries(tokens, sentence, spans, { startMs: 0, endMs: 900 })).toEqual({ startMs: 0, endMs: 1300 });
  });

  it('widens a start that lands inside a word to the word start', () => {
    expect(snapRangeToWordBoundaries(tokens, sentence, spans, { startMs: 900, endMs: 1800 })).toEqual({ startMs: 500, endMs: 1800 });
  });

  it('leaves a range on word edges alone', () => {
    expect(snapRangeToWordBoundaries(tokens, sentence, spans, { startMs: 0, endMs: 500 })).toEqual({ startMs: 0, endMs: 500 });
  });
});

describe('dropLeadingParticles', () => {
  // エピソード1で、私は…: the aligner gives the numeral an <unk> token, leaving で orphaned.
  const tokens = [
    { text: 'エピソード', start: 0.45, end: 1.8 },
    { text: '<eps>', start: 1.8, end: 1.97 },
    { text: '<unk>', start: 1.97, end: 2.48 },
    { text: 'で', start: 2.48, end: 2.84 },
    { text: '<eps>', start: 2.84, end: 3.58 },
    { text: '私', start: 3.58, end: 4.33 },
    { text: 'は', start: 4.33, end: 4.68 },
  ];

  it('starts after a particle whose host is outside the span', () => {
    expect(dropLeadingParticles(tokens, { startMs: 2480, endMs: 4680 })).toEqual({ startMs: 3580, endMs: 4680 });
  });

  it('keeps a phrase that opens on a content word', () => {
    expect(dropLeadingParticles(tokens, { startMs: 3580, endMs: 4680 })).toEqual({ startMs: 3580, endMs: 4680 });
  });

  it('keeps a particle when nothing usable would remain', () => {
    expect(dropLeadingParticles(tokens, { startMs: 2480, endMs: 3700 })).toEqual({ startMs: 2480, endMs: 3700 });
  });
});
