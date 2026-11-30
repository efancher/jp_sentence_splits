import { describe, expect, it } from 'vitest';

import { isChainEligibleLength, prioritiseForAlignment } from '../scripts/lib/alignmentPriority';

describe('prioritiseForAlignment', () => {
  const text = new Map([
    ['short1', 'はい'],
    ['long1', 'これは長い文章の例です'],
    ['short2', 'ありがとう'],
    ['long2', '昨日は友達と一緒に映画を見に行きました'],
  ]);

  it('puts chain-eligible sentences first, keeping order within each tier', () => {
    const rows = ['short1', 'long1', 'short2', 'long2'].map((sentenceId) => ({ sentenceId }));
    expect(prioritiseForAlignment(rows, text).map((r) => r.sentenceId)).toEqual(['long1', 'long2', 'short1', 'short2']);
  });

  it('keeps every row, treating missing text as short', () => {
    const rows = [{ sentenceId: 'unknown' }, { sentenceId: 'long1' }];
    expect(prioritiseForAlignment(rows, text)).toHaveLength(2);
    expect(prioritiseForAlignment(rows, text)[0].sentenceId).toBe('long1');
  });

  it('measures length after trimming', () => {
    expect(isChainEligibleLength('  はい  ')).toBe(false);
    expect(isChainEligibleLength('あいうえおかきくけこ')).toBe(true);
  });
});
