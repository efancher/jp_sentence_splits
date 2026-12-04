import { describe, expect, it } from 'vitest';
import { shadowRevisitDue, summarizeShadowPasses } from './shadowSchedule';

const at = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).toISOString();

describe('shadow schedule', () => {
  it('counts distinct days and keeps the latest pass', () => {
    const map = summarizeShadowPasses([
      { sentenceId: 'a', at: at(2026, 12, 1, 9) },
      { sentenceId: 'a', at: at(2026, 12, 1, 15) },
      { sentenceId: 'a', at: at(2026, 12, 5) },
    ]);
    expect(map.get('a')).toEqual({ days: 2, lastAt: at(2026, 12, 5) });
  });

  it('is due after 3 days for a first pass, 7 for a second, and never for unshadowed sentences', () => {
    const first = summarizeShadowPasses([{ sentenceId: 'a', at: at(2026, 12, 1) }]).get('a');
    expect(shadowRevisitDue(first, new Date(2026, 11, 3, 8))).toBe(false);
    expect(shadowRevisitDue(first, new Date(2026, 11, 4, 8))).toBe(true);
    const second = summarizeShadowPasses([
      { sentenceId: 'a', at: at(2026, 12, 1) },
      { sentenceId: 'a', at: at(2026, 12, 4) },
    ]).get('a');
    expect(shadowRevisitDue(second, new Date(2026, 11, 10, 8))).toBe(false);
    expect(shadowRevisitDue(second, new Date(2026, 11, 11, 8))).toBe(true);
    expect(shadowRevisitDue(undefined, new Date())).toBe(false);
  });
});
