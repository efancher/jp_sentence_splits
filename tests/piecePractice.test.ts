import { describe, expect, it } from 'vitest';

import { pieceKeyWord, withPracticePieces } from '../src/lib/piecePractice';
import { planPieces } from '../src/lib/productionScaffold';

const japanese = '昨日の夜は友達と一緒に映画を見に行きました。';
const hints = [
  { japanese: '昨日', meaning: 'yesterday' },
  { japanese: '友達', meaning: 'friend' },
  { japanese: '映画', meaning: 'movie' },
  { japanese: '見', meaning: 'watch' },
];

describe('piece practice on other sentences', () => {
  const pieces = planPieces(japanese, hints, 0)!;

  it('finds the key word of a piece', () => {
    expect(pieceKeyWord(pieces[0]!, japanese, hints)).toBe('昨日');
  });

  it('swaps in the shortest other-sentence piece with the same key word, one sentence per piece', () => {
    const other = { japanese: '友達と映画を見ました。', hints: [{ japanese: '友達', meaning: 'friend' }, { japanese: '映画', meaning: 'movie' }, { japanese: '見', meaning: 'watch' }] };
    const out = withPracticePieces(pieces, japanese, hints, [
      { sentenceId: 'b', ...other },
      { sentenceId: 'c', ...other },
    ]);
    const swapped = out.filter((piece) => piece.practice);
    expect(swapped.length).toBeGreaterThan(0);
    expect(new Set(swapped.map((piece) => piece.practice!.sentenceId)).size).toBe(swapped.length);
    for (const piece of swapped) expect(piece.practice!.text).not.toBe(piece.text);
    // marks stay keyed by the original piece text
    expect(out.map((piece) => piece.text)).toEqual(pieces.map((piece) => piece.text));
  });

  it('keeps the original piece when no other sentence holds the key word', () => {
    const out = withPracticePieces(pieces, japanese, hints, [
      { sentenceId: 'b', japanese: '猫が好きです、とても大きい猫です。', hints: [{ japanese: '猫', meaning: 'cat' }, { japanese: '好き', meaning: 'like' }, { japanese: '大きい', meaning: 'big' }] },
    ]);
    expect(out.every((piece) => !piece.practice)).toBe(true);
  });
});
