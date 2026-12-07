import { describe, expect, it, vi } from 'vitest';
import { buildAttemptDetail, EMPTY_LADDER, grammarHintLines, revealNext, usedHelp, visibleHints } from '../src/lib/productionAttempt';
import { runProductionJudge } from '../src/lib/productionJudgeRun';
import { logSentenceLearningEvent } from '../src/db/repository';
import { resetDbForTests } from '../src/db/database';
import { remoteToSentenceLearningEvent, sentenceLearningEventToRemote } from '../src/sync/mappers';

const limits = { vocabTotal: 2, grammarMax: 2 } as const;

describe('hint ladder', () => {
  it('opens each track independently, one step at a time, and stops at the end', () => {
    let ladder = revealNext(EMPTY_LADDER, 'grammar', limits);
    expect(ladder).toEqual({ vocabRevealed: 0, grammarLevel: 1, referenceShown: false });
    ladder = revealNext(revealNext(revealNext(ladder, 'vocab', limits), 'vocab', limits), 'vocab', limits);
    expect(ladder.vocabRevealed).toBe(2);
    expect(revealNext(revealNext(ladder, 'grammar', limits), 'grammar', limits).grammarLevel).toBe(2);
    expect(revealNext(EMPTY_LADDER, 'grammar', { vocabTotal: 0, grammarMax: 0 })).toEqual(EMPTY_LADDER);
  });

  it('shows only opened vocabulary and the structure only at level 2', () => {
    const hints = [{ japanese: '朝ご飯', meaning: 'breakfast' }, { japanese: '食べた', meaning: 'ate' }];
    expect(visibleHints(hints, revealNext(EMPTY_LADDER, 'vocab', limits))).toEqual([hints[0]]);
    const patterns = [{ name: '〜ている', template: 'V-te + いる' }];
    expect(grammarHintLines(patterns, 1)).toEqual(['〜ている']);
    expect(grammarHintLines(patterns, 2)).toEqual(['〜ている  (V-te + いる)']);
    expect(usedHelp(EMPTY_LADDER)).toBe(false);
    expect(usedHelp(revealNext(EMPTY_LADDER, 'reference', limits))).toBe(true);
  });
});

describe('runProductionJudge', () => {
  const stageA = JSON.stringify({
    interpreted_meaning: 'I ate breakfast.',
    literal_gloss: 'breakfast ate',
    grammar: [],
    vocabulary: [],
    issues: [],
    naturalness: 'natural',
    ambiguities: [],
    confidence: 0.9,
  });
  const stageB = (verdict: string) =>
    JSON.stringify({
      comparison: 'none',
      verdict,
      meaning_match: 'full',
      grammar_assessment: 'correct',
      naturalness_assessment: 'natural',
      target_grammar_assessment: 'not_applicable',
      positive_feedback: [],
      issues: [],
      minimal_correction: null,
      correction_explanation: null,
      confidence: 0.8,
    });

  it('runs one analysis then votes, and combines them', async () => {
    const verdicts = ['fine', 'fine', 'valid_different_nuance'];
    const ask = vi.fn(async (_prompt: string, label: string) => (label.includes('analysis') ? stageA : stageB(verdicts.shift()!)));
    const result = await runProductionJudge({ english: 'I ate breakfast.', answer: '朝ご飯を食べた。', reference: '朝ご飯を食べた。' }, ask);
    expect(ask).toHaveBeenCalledTimes(4);
    expect(result.ok && result.judgement.reply.verdict).toBe('fine');
    expect(result.ok && result.judgement.telemetry.votes).toHaveLength(3);
  });

  it('reports a problem instead of throwing when the box fails or replies are unusable', async () => {
    const down = await runProductionJudge({ english: 'x', answer: 'y', reference: 'z' }, async () => {
      throw new Error('box offline');
    });
    expect(down).toEqual({ ok: false, problem: 'box offline' });
    const junk = await runProductionJudge({ english: 'x', answer: 'y', reference: 'z' }, async () => 'not json');
    expect(junk.ok).toBe(false);
  });
});

describe('production_attempt event', () => {
  it('round-trips the detail through the sync mapper and omits the column when absent', async () => {
    await resetDbForTests();
    expect(buildAttemptDetail({ prepVersion: 1, ladder: EMPTY_LADDER, tries: 1, startRung: 1 }).startRung).toBe(1);
    expect(buildAttemptDetail({ prepVersion: 1, ladder: EMPTY_LADDER, tries: 1 })).not.toHaveProperty('startRung');
    const detail = buildAttemptDetail({ prepVersion: 1, ladder: { vocabRevealed: 1, grammarLevel: 0, referenceShown: false }, tries: 2 });
    const event = await logSentenceLearningEvent({
      visitId: 'v', action: 'production_attempt', bookId: 'b', sentenceId: 's', learnerAnswer: '行く', outcome: 'close', assessmentSource: 'self', production: detail,
    });
    const remote = sentenceLearningEventToRemote(event, 'owner', 1);
    expect(remote.production).toEqual(detail);
    expect(remoteToSentenceLearningEvent({ ...remote }).production).toEqual(detail);
    const plain = sentenceLearningEventToRemote({ ...event, production: undefined }, 'owner', 1);
    expect(plain).not.toHaveProperty('production');
  });
});
