import { describe, expect, it } from 'vitest';
import { buildProductionPrompt, parseProductionReply } from '../src/lib/productionPrep';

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

  it('builds a numbered prompt', () => {
    expect(buildProductionPrompt([{ japanese: '行く。', translation: 'I go.' }])).toContain('Sentence 1: 行く。 || I go.');
  });
});
