import { describe, expect, it } from 'vitest';
import { buildProductionPrompt, parseProductionReply, type ProductionPrep } from '../src/lib/productionPrep';
import { remoteToSentenceExtras, sentenceExtrasToRemote } from '../src/sync/mappers';

describe('sentence extras productionPrep sync mapping', () => {
  const now = '2026-12-07T00:00:00.000Z';
  const prep: ProductionPrep = { prompt: 'I go.', context: {}, hints: [{ japanese: '行く', meaning: 'go' }], version: 1 };

  it('only sends production_prep when set, and round-trips it', () => {
    expect(sentenceExtrasToRemote({ id: 's', createdAt: now, updatedAt: now }, 'o', 1)).not.toHaveProperty('production_prep');
    const remote = sentenceExtrasToRemote({ id: 's', productionPrep: prep, createdAt: now, updatedAt: now }, 'o', 1);
    expect(remote.production_prep).toEqual(prep);
    expect(remoteToSentenceExtras({ ...remote }).productionPrep).toEqual(prep);
    expect(remoteToSentenceExtras({ id: 's', created_at: now, updated_at: now, production_prep: null }).productionPrep).toBeUndefined();
  });
});

const sentences = [{ japanese: '朝ご飯を一人で食べた。' }, { japanese: 'ありがとう。' }, { japanese: '行く。' }];

describe('parseProductionReply', () => {
  const reply = [
    '=== Sentence 1 ===',
    'PROMPT: I ate breakfast alone.',
    'SPEAKER: a friend',
    'LISTENER: unknown',
    'REGISTER: casual',
    'HINT: 食べた | ate',
    'HINT: 朝ご飯 | breakfast',
    'HINT: 存在しない | not in sentence',
    '=== Sentence 2 ===',
    'PROMPT: ありがとう means thanks.',
  ].join('\n');

  it('parses context, drops unknown values, and orders valid hints by position', () => {
    const [first] = parseProductionReply(reply, sentences);
    expect(first).toMatchObject({ prompt: 'I ate breakfast alone.', context: { speaker: 'a friend', register: 'casual' } });
    expect(first!.context.listener).toBeUndefined();
    expect(first!.hints.map((h) => h.japanese)).toEqual(['朝ご飯', '食べた']);
  });

  it('rejects a prompt containing Japanese and returns null for missing sections', () => {
    const out = parseProductionReply(reply, sentences);
    expect(out[1]).toBeNull();
    expect(out[2]).toBeNull();
  });

  it('keeps only valid variations: known dimension, English prompt, Japanese answer, one per dimension, max two', () => {
    const lines = (...v: string[]) => ['=== Sentence 1 ===', 'PROMPT: I ate breakfast alone.', ...v].join('\n');
    const [prep] = parseProductionReply(
      lines(
        'VARIATION: politeness | I ate breakfast alone (polite). | 朝ご飯を一人で食べました。',
        'VARIATION: politeness | Again polite. | 朝ご飯を一人で食べました。',
        'VARIATION: color | Changed color. | 青い朝ご飯を食べた。',
        'VARIATION: tense | 朝ご飯を食べる。 | 朝ご飯を一人で食べる。',
        'VARIATION: negation | I did not eat breakfast alone. | 朝ご飯を一人で食べなかった。',
        'VARIATION: subject | He ate it. | 彼は朝ご飯を一人で食べた。',
      ),
      sentences,
    );
    expect(prep!.variations!.map((v) => v.dimension)).toEqual(['politeness', 'negation']);
    expect(parseProductionReply(lines('VARIATION: tense | Same. | 朝ご飯を一人で食べた。'), sentences)[0]!.variations).toBeUndefined();
  });

  it('builds a numbered prompt', () => {
    expect(buildProductionPrompt([{ japanese: '行く。', translation: 'I go.' }])).toContain('Sentence 1: 行く。 || I go.');
  });
});
