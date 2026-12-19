import { describe, expect, it } from 'vitest';

import {
  explanationSenses,
  externalGrammarLinks,
  grammarSearchTerm,
  MAX_EXPLANATION_SENSES,
} from './grammarExplanation';
import { buildReferenceIndex } from './grammarReference';

const reference = [
  { id: 'temoii', pattern: '〜てもいい', level: 'N5', formation: 'Vて + もいい' },
  { id: 'ni-a', pattern: '〜に（destination）', level: 'N5' },
  { id: 'ni-b', pattern: '〜に（time）', level: 'N5' },
  { id: 'ni-c', pattern: '〜に（purpose）', level: 'N4' },
  { id: 'ni-d', pattern: '〜に（frequency）', level: 'N4' },
  { id: 'nodetail', pattern: '〜ところ', level: 'N3' },
];
const details = {
  temoii: { meaning: 'it is okay to', examples: [{ ja: '食べてもいい。', en: 'You may eat.' }] },
  'ni-a': { meaning: 'to' },
  'ni-b': { meaning: 'at' },
  'ni-c': { meaning: 'in order to' },
  'ni-d': { notes: 'per' },
};
const index = buildReferenceIndex(reference);

describe('explanationSenses', () => {
  it('resolves a learner pattern through its name and returns the curated text', () => {
    const { senses, truncated } = explanationSenses({ id: 'p1', canonicalName: '～てもいい' }, index, details);
    expect(senses).toHaveLength(1);
    expect(senses[0]).toMatchObject({ pattern: '〜てもいい', level: 'N5', detail: { meaning: 'it is okay to' } });
    expect(truncated).toBe(false);
  });

  it('matches through aliases and returns nothing for an unknown pattern', () => {
    expect(explanationSenses({ id: 'p1', canonicalName: 'x', aliases: ['てもいい'] }, index, details).senses).toHaveLength(1);
    expect(explanationSenses({ id: 'p2', canonicalName: '〜わけがない' }, index, details).senses).toEqual([]);
  });

  it('caps an ambiguous pattern at a few senses and says so', () => {
    const { senses, truncated } = explanationSenses({ id: 'p3', canonicalName: '〜に' }, index, details);
    expect(senses).toHaveLength(MAX_EXPLANATION_SENSES);
    expect(truncated).toBe(true);
  });

  it('skips curated entries that have no explanation text', () => {
    expect(explanationSenses({ id: 'p4', canonicalName: '〜ところ' }, index, details).senses).toEqual([]);
  });
});

describe('externalGrammarLinks', () => {
  it('searches the bare pattern without wave dashes or notes, URL-encoded', () => {
    expect(grammarSearchTerm('〜てもいい（permission）')).toBe('てもいい');
    expect(grammarSearchTerm('〜ても / でも')).toBe('ても');
    const links = externalGrammarLinks('〜てもいい');
    expect(links.map((link) => link.label)).toEqual(['JLPT Sensei', 'Imabi', 'Tae Kim']);
    expect(links[0]!.url).toBe(`https://www.google.com/search?q=${encodeURIComponent('site:jlptsensei.com てもいい grammar')}`);
  });
});
