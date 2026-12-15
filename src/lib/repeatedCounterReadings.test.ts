import { describe, expect, it } from 'vitest';
import {
  findRepeatedCounterReadings,
  replaceNthCounterReading,
} from './repeatedCounterReadings';

const SIX = '6日[むいか]というのは6日[むいか]ですね。';

describe('repeatedCounterReadings', () => {
  it('flags a counter span repeated with an identical reading', () => {
    const groups = findRepeatedCounterReadings(SIX);
    expect(groups).toHaveLength(1);
    expect(groups[0].map((s) => s.surface)).toEqual(['6日', '6日']);
  });

  it('ignores differing readings and single occurrences', () => {
    expect(findRepeatedCounterReadings('6日[むいか]というのは6日[ろくにち]ですね。')).toEqual([]);
    expect(findRepeatedCounterReadings('今日は5日[いつか]です。')).toEqual([]);
  });

  it('replaces only the requested occurrence', () => {
    expect(replaceNthCounterReading(SIX, '6日', 1, 'ろくにち')).toBe(
      '6日[むいか]というのは6日[ろくにち]ですね。',
    );
    expect(replaceNthCounterReading(SIX, '6日', 2, 'ろくにち')).toBeNull();
  });
});
