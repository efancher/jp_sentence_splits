import { describe, expect, it } from 'vitest';

import { availableRungs, clampRung, locateHints, planGaps, planPieces, topRungFor } from '../src/lib/productionScaffold';

const short = '朝ご飯を食べました。';
const shortHints = [{ japanese: '朝ご飯', meaning: 'breakfast' }, { japanese: '食べ', meaning: 'eat' }];
const long = '昨日は友達と一緒に新しいレストランでおいしい魚を食べました。';
const longHints = [
  { japanese: '昨日', meaning: 'yesterday' },
  { japanese: '友達', meaning: 'friend' },
  { japanese: '新しい', meaning: 'new' },
  { japanese: 'レストラン', meaning: 'restaurant' },
  { japanese: '魚', meaning: 'fish' },
  { japanese: '食べ', meaning: 'eat' },
];

describe('locateHints', () => {
  it('finds hints in order and drops ones that are not in the sentence', () => {
    const spans = locateHints(short, [{ japanese: '食べた', meaning: 'ate' }, ...shortHints]);
    expect(spans.map((span) => span.text)).toEqual(['朝ご飯', '食べ']);
    expect(short.slice(spans[1]!.start, spans[1]!.end)).toBe('食べ');
  });
});

describe('planGaps', () => {
  it('blanks the last key word for one gap, and keeps the text intact', () => {
    const segments = planGaps(short, shortHints, 4)!;
    expect(segments.map((segment) => segment.text).join('')).toBe(short);
    expect(segments.filter((segment) => segment.gap).map((segment) => segment.text)).toEqual(['食べ']);
  });

  it('blanks about half of the key words, spread out, for several gaps', () => {
    const segments = planGaps(long, longHints, 3)!;
    expect(segments.map((segment) => segment.text).join('')).toBe(long);
    const gaps = segments.filter((segment) => segment.gap).map((segment) => segment.text);
    expect(gaps).toEqual(['友達', 'レストラン', '食べ']);
  });

  it('returns null when no hint can be located', () => {
    expect(planGaps(short, [{ japanese: '犬', meaning: 'dog' }], 4)).toBeNull();
  });
});

describe('planPieces', () => {
  it('splits a long sentence into 3-4 consecutive pieces that rebuild it', () => {
    const pieces = planPieces(long, longHints)!;
    expect(pieces.length).toBeGreaterThanOrEqual(3);
    expect(pieces.length).toBeLessThanOrEqual(4);
    expect(pieces.map((piece) => piece.text).join('')).toBe(long);
    expect(pieces.every((piece) => piece.cue.length > 0)).toBe(true);
  });

  it('is null for short sentences or too few key words', () => {
    expect(planPieces(short, shortHints)).toBeNull();
    expect(planPieces(long, longHints.slice(0, 2))).toBeNull();
  });
});

describe('rungs', () => {
  it('tops out at 5 for buildable sentences, 4 with a gap, otherwise 2', () => {
    expect(topRungFor(long, longHints)).toBe(5);
    expect(topRungFor(short, shortHints)).toBe(4);
    expect(topRungFor(short, [])).toBe(2);
  });

  it('offers rungs from the top down and clamps unavailable ones', () => {
    expect(availableRungs(short, shortHints)).toEqual([4, 3, 2, 1, 0]);
    expect(availableRungs(short, [])).toEqual([2, 1, 0]);
    expect(clampRung(5, short, shortHints)).toBe(4);
    expect(clampRung(1, short, shortHints)).toBe(1);
  });
});

describe('planPieces cues', () => {
  it('names unglossed content inside a piece so the cue matches what is checked', () => {
    const sentence = 'ケーキは、日本ではクリームといちごをたくさん使ったものが人気です。';
    const hints = [
      { japanese: 'ケーキは', meaning: 'as for cake (topic marker)' },
      { japanese: 'クリーム', meaning: 'cream' },
      { japanese: 'いちご', meaning: 'strawberries' },
      { japanese: '人気', meaning: 'popular' },
    ];
    const pieces = planPieces(sentence, hints)!;
    expect(pieces.map((piece) => piece.text).join('')).toBe(sentence);
    expect(pieces[0]!.text).toBe('ケーキは、日本では');
    expect(pieces[0]!.cue).toContain('日本では');
    expect(pieces[1]!.cue).not.toContain('plus');
  });
});
