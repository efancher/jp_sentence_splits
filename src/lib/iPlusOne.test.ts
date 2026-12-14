import { describe, expect, it } from 'vitest';

import {
  episodeMomentumBoost,
  grammarLevelCosts,
  knownGrammarEntries,
  orderByIPlusOne,
  orderByStrictIPlusOne,
  type IPlusOneItem,
} from './iPlusOne';
import { buildKnownLemmaSet, lemmaKey, type LemmaSource } from './unknownLemmas';

const tok = (word: string, selectedByDefault = true, pos?: string): LemmaSource => ({
  expression: word,
  reading: word,
  selectedByDefault,
  ...(pos ? { pos } : {}),
});
const sentence = (sentenceId: string, ...words: string[]): IPlusOneItem => ({
  sentenceId,
  suggestions: words.map((w) => tok(w)),
});
const known = buildKnownLemmaSet([[tok('猫'), tok('犬'), tok('水')]]);

describe('orderByIPlusOne', () => {
  it('serves 1-2 unknown sentences first, then all-known, then stretch, then unscorable', () => {
    const items: IPlusOneItem[] = [
      { sentenceId: 'untokenized', suggestions: [] },
      sentence('hard', '雨', '傘', '風', '雲'),
      sentence('easy', '猫', '犬'),
      sentence('i1', '猫', '空'),
    ];
    expect(orderByIPlusOne(items, known)).toEqual(['i1', 'easy', 'hard', 'untokenized']);
  });

  it('puts all-known sentences with shaky known words first, without jumping ahead of i+1 sentences', () => {
    const weak = new Map([[lemmaKey('犬', '犬'), 0.3]]);
    const items: IPlusOneItem[] = [sentence('plain', '猫'), sentence('shaky', '犬'), sentence('i1', '猫', '空')];
    expect(orderByIPlusOne(items, known, { weak })).toEqual(['i1', 'shaky', 'plain']);
  });

  it('ranks i+1 sentences by how many other sentences their unknown word unlocks', () => {
    const items: IPlusOneItem[] = [
      sentence('lonely', '猫', '珍'),
      sentence('shared-a', '猫', '空'),
      sentence('shared-b', '犬', '空'),
    ];
    expect(orderByIPlusOne(items, known)).toEqual(['shared-a', 'shared-b', 'lonely']);
  });

  it('does not let a widely shared filler outrank a content word', () => {
    const filler = (sentenceId: string): IPlusOneItem => ({
      sentenceId,
      suggestions: [tok('猫'), tok('うん', true, '感動詞/一般')],
    });
    const items: IPlusOneItem[] = [
      filler('filler-1'),
      filler('filler-2'),
      filler('filler-3'),
      sentence('content', '猫', '空'),
      sentence('content-2', '犬', '空'),
    ];
    // うん unlocks three sentences, 空 two; unweighted, the うん sentences would lead.
    const order = orderByIPlusOne(items, known);
    expect(order.slice(0, 2)).toEqual(['content', 'content-2']);
    expect([...order].sort()).toEqual(['content', 'content-2', 'filler-1', 'filler-2', 'filler-3']);
  });

  it('breaks ties by fewer unknowns, then reading order', () => {
    const items: IPlusOneItem[] = [sentence('two', '猫', '空', '星'), sentence('b', '猫', '海'), sentence('a', '犬', '山')];
    // 'two' has 2 unknowns (空, 星), 'a'/'b' have 1 each and equal unlock value.
    expect(orderByIPlusOne(items, known)).toEqual(['b', 'a', 'two']);
  });

  it('draws every fifth slot from the stretch pool while i+1 sentences remain', () => {
    const ready = Array.from({ length: 8 }, (_, i) => sentence(`r${i}`, '猫', `新${i}`));
    const stretch = [sentence('s1', '雨', '傘', '風', '雲'), sentence('s2', '雨', '傘', '風', '雲', '星')];
    const order = orderByIPlusOne([...stretch, ...ready], known);
    expect(order[4]).toBe('s1');
    expect(order[9]).toBe('s2');
    expect(order.filter((id) => id.startsWith('r'))).toHaveLength(8);
  });

  it('favours sentences from episodes with many started sentences, breaking ties and lifting close calls', () => {
    // Same unknown count and unlock value, so only the episode momentum separates them.
    const tied = [
      { ...sentence('cold', '猫', '空'), momentum: 0 },
      { ...sentence('warm', '猫', '海'), momentum: 6 },
    ];
    expect(orderByIPlusOne(tied, known)).toEqual(['warm', 'cold']);
    // A word that unlocks two other sentences is worth 2; +50% on a 1-value word (1.5) still loses to it.
    const items = [
      { ...sentence('shared-a', '猫', '空'), momentum: 0 },
      { ...sentence('shared-b', '犬', '空'), momentum: 0 },
      { ...sentence('warm-lone', '猫', '海'), momentum: 10 },
    ];
    const order = orderByIPlusOne(items, known);
    expect(order.indexOf('warm-lone')).toBeGreaterThan(order.indexOf('shared-a'));
  });

  it('caps the episode boost and is neutral when momentum is absent', () => {
    expect(episodeMomentumBoost(undefined)).toBe(1);
    expect(episodeMomentumBoost(10)).toBe(1.5);
    expect(episodeMomentumBoost(500)).toBe(1.5);
  });

  it('is a permutation: nothing is dropped or duplicated', () => {
    const items: IPlusOneItem[] = [
      sentence('a', '猫'),
      sentence('b', '雨', '傘', '風'),
      { sentenceId: 'c', suggestions: undefined },
      { sentenceId: 'd', suggestions: [tok('は', false)] },
      sentence('e', '猫', '空'),
    ];
    expect([...orderByIPlusOne(items, known)].sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('treats a lemma as known once it is in the known set, wherever it was met', () => {
    const items: IPlusOneItem[] = [sentence('new', '猫', '空'), sentence('met', '猫', '空')];
    const withSky = buildKnownLemmaSet([[tok('猫')]], [lemmaKey('空', '空')]);
    // With 空 known, both sentences are all-known and keep reading order.
    expect(orderByIPlusOne(items, withSky)).toEqual(['new', 'met']);
  });

  it('returns an empty order for no items', () => {
    expect(orderByIPlusOne([], known)).toEqual([]);
  });
});

describe('grammarLevelCosts', () => {
  const entries = new Map<string, string | undefined>([
    ['n5a', 'N5'],
    ['n5b', 'N5'],
    ['n4a', 'N4'],
    ['n2a', 'N2'],
    ['plain', undefined],
  ]);

  it('holds back levels above the easiest level that is under 60% met', () => {
    // N5 is half met, so N5 is the frontier: N4 costs 2, N2 costs 4.
    expect([...grammarLevelCosts(entries, new Set(['n5a']))]).toEqual([['n4a', 2], ['n2a', 4]]);
  });

  it('opens the next level once the easier one is mostly met', () => {
    // N5 fully met, N4 not: frontier is N4, so only N2 costs more.
    expect([...grammarLevelCosts(entries, new Set(['n5a', 'n5b']))]).toEqual([['n2a', 3]]);
  });

  it('makes a far-level pattern push a sentence out of the ready pool', () => {
    const items: IPlusOneItem[] = [
      { ...sentence('advanced', '猫', '空'), grammar: ['n2a'] },
      { ...sentence('basic', '猫', '空', '雲', '風'), grammar: [] },
    ];
    const knownGrammar = new Set(['n5a']);
    const grammarCost = grammarLevelCosts(entries, knownGrammar);
    // advanced is 1 word + 1 pattern (ready); with the N2 pattern costing 4 it becomes 5 and falls behind basic (3).
    expect(orderByIPlusOne(items, known, { knownGrammar })).toEqual(['advanced', 'basic']);
    expect(orderByIPlusOne(items, known, { knownGrammar, grammarCost })).toEqual(['basic', 'advanced']);
  });
});

describe('orderByIPlusOne with grammar', () => {
  const withGrammar = (item: IPlusOneItem, ...grammar: string[]): IPlusOneItem => ({ ...item, grammar });
  const knownGrammar = new Set(['temiru']);

  it('counts an unmet curated pattern like an unknown word, so one word plus one pattern is still i+1', () => {
    const items: IPlusOneItem[] = [
      withGrammar(sentence('too-much', '猫', '空', '雲'), 'nagara'),
      withGrammar(sentence('words-and-grammar', '猫', '空'), 'nagara'),
      withGrammar(sentence('seen-grammar', '猫', '空'), 'temiru'),
    ];
    // seen-grammar: 1 unknown; words-and-grammar: 2 (ready); too-much: 3 (stretch).
    expect(orderByIPlusOne(items, known, { knownGrammar })).toEqual(['seen-grammar', 'words-and-grammar', 'too-much']);
  });

  it('treats a known-words sentence with a new pattern as i+1, ahead of an all-known one', () => {
    const items: IPlusOneItem[] = [
      withGrammar(sentence('plain', '猫', '犬')),
      withGrammar(sentence('new-pattern', '猫', '犬'), 'nagara'),
    ];
    expect(orderByIPlusOne(items, known, { knownGrammar })).toEqual(['new-pattern', 'plain']);
  });

  it('ignores grammar when no known-grammar set is given', () => {
    const items: IPlusOneItem[] = [
      sentence('b', '猫', '空', '雲', '風'),
      withGrammar(sentence('a', '猫', '空'), 'g1', 'g2', 'g3'),
    ];
    expect(orderByIPlusOne(items, known)).toEqual(['a', 'b']);
    expect(orderByIPlusOne(items, known, { knownGrammar: new Set() })).toEqual(['b', 'a']);
  });
});

describe('knownGrammarEntries', () => {
  const exposures = new Map([['a', 1], ['b', 2], ['c', 5]]);

  it('needs more than one introduced sentence', () => {
    expect([...knownGrammarEntries(exposures)].sort()).toEqual(['b', 'c']);
  });

  it('drops a pattern the learner tapped and found shaky, however often seen', () => {
    expect([...knownGrammarEntries(exposures, new Set(['c']))]).toEqual(['b']);
  });

  it('honours a custom exposure bar', () => {
    expect([...knownGrammarEntries(exposures, new Set(), 1)].sort()).toEqual(['a', 'b', 'c']);
  });
});

describe('orderByStrictIPlusOne', () => {
  it('serves every all-known sentence before adding a new word', () => {
    const items: IPlusOneItem[] = [
      sentence('new', '猫', '空'),
      sentence('known-a', '猫', '犬'),
      sentence('known-b', '水'),
    ];
    expect(orderByStrictIPlusOne(items, known)).toEqual(['known-a', 'known-b', 'new']);
  });

  it('serves all-known sentences with shaky known words first, the shakiest first', () => {
    const weak = new Map([[lemmaKey('犬', '犬'), 0.4], [lemmaKey('水', '水'), 0.1]]);
    const items: IPlusOneItem[] = [
      sentence('plain', '猫'),
      sentence('slightly', '水'),
      sentence('very', '犬', '猫'),
    ];
    expect(orderByStrictIPlusOne(items, known, { weak })).toEqual(['very', 'slightly', 'plain']);
    expect(orderByStrictIPlusOne(items, known)).toEqual(['plain', 'slightly', 'very']);
  });

  it('serves the sentences a new word completes before adding another', () => {
    const items: IPlusOneItem[] = [
      sentence('sky-1', '猫', '空'),
      sentence('sea-1', '猫', '海'),
      sentence('sky-sea', '空', '海', '犬'),
      sentence('sky-2', '犬', '空'),
      sentence('sky-rain', '空', '雨'),
    ];
    // 空 is the sole new word in two sentences, 海 in one: 空 first, then everything it completes.
    // sky-sea then needs only 海, so 海 is next with both its sentences; 雨 last.
    expect(orderByStrictIPlusOne(items, known)).toEqual(['sky-1', 'sky-2', 'sea-1', 'sky-sea', 'sky-rain']);
  });

  it('breaks a tie between equally unlocking words by how many multi-piece sentences each brings closer', () => {
    const items: IPlusOneItem[] = [
      sentence('sky-1', '猫', '空'),
      sentence('sea-1', '猫', '海'),
      // Both words complete one sentence alone; 海 also appears in two sentences that need one more new word.
      sentence('sea-rain', '海', '雨'),
      sentence('sea-wind', '海', '風'),
    ];
    expect(orderByStrictIPlusOne(items, known)[0]).toBe('sea-1');
  });

  it('prefers a word already met once over a more widely shared new one', () => {
    const items: IPlusOneItem[] = [
      sentence('shared-a', '猫', '空'),
      sentence('shared-b', '犬', '空'),
      sentence('met-once', '猫', '海'),
    ];
    const reinforce = new Set([lemmaKey('海', '海')]);
    expect(orderByStrictIPlusOne(items, known, { reinforce })[0]).toBe('met-once');
    expect(orderByStrictIPlusOne(items, known)[0]).toBe('shared-a');
  });

  it('counts unmet grammar as a piece and adds it to the list once introduced', () => {
    const items: IPlusOneItem[] = [
      { ...sentence('pattern-and-word', '猫', '空'), grammar: ['nagara'] },
      { ...sentence('pattern', '猫'), grammar: ['nagara'] },
      { ...sentence('pattern-2', '犬'), grammar: ['nagara'] },
      sentence('word', '犬', '海'),
    ];
    // nagara is the sole piece in two sentences; then 空 and 海 tie, and the earlier sentence goes first.
    expect(orderByStrictIPlusOne(items, known, { knownGrammar: new Set() })).toEqual([
      'pattern',
      'pattern-2',
      'pattern-and-word',
      'word',
    ]);
  });

  it('holds a costly far-level pattern back behind single new words', () => {
    const items: IPlusOneItem[] = [{ ...sentence('n2', '猫'), grammar: ['n2a'] }, sentence('word', '猫', '空')];
    const grammarCost = new Map([['n2a', 3]]);
    expect(orderByStrictIPlusOne(items, known, { knownGrammar: new Set(), grammarCost })).toEqual(['word', 'n2']);
  });

  it('falls back to the cheapest sentence when no sentence has a single new piece', () => {
    const items: IPlusOneItem[] = [
      sentence('three', '雨', '傘', '風'),
      sentence('two', '空', '海'),
      sentence('after-two', '犬', '空', '海'),
    ];
    expect(orderByStrictIPlusOne(items, known)).toEqual(['two', 'after-two', 'three']);
  });

  it('puts not-scorable sentences last and drops nothing', () => {
    const items: IPlusOneItem[] = [
      { sentenceId: 'untokenized', suggestions: [] },
      sentence('new', '猫', '空'),
      sentence('easy', '猫'),
    ];
    expect(orderByStrictIPlusOne(items, known)).toEqual(['easy', 'new', 'untokenized']);
  });

  it('orders a corpus of thousands of sentences quickly', () => {
    const items = Array.from({ length: 9000 }, (_, i) =>
      sentence(`s${i}`, '猫', `w${i % 700}`, `w${(i * 7) % 1300}`, `w${(i * 13) % 2100}`),
    );
    const started = performance.now();
    const order = orderByStrictIPlusOne(items, known);
    expect(new Set(order).size).toBe(9000);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});
