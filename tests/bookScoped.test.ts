import { describe, expect, it } from 'vitest';

import {
  audioRank,
  bookTranslationOverride,
  pickAudioBySentence,
  pickSentenceAudio,
  resolveBookTranslation,
  withBookTranslation,
} from '../src/lib/bookScoped';

const clip = (id: string, bookId: string | undefined, importedAt: string, sourceId?: string) => ({
  id,
  sentenceId: 's1',
  bookId,
  importedAt,
  sourceId,
});

describe('audio resolution', () => {
  it('ranks own book, then unassigned, then other books', () => {
    expect(audioRank({ bookId: 'a' }, 'a')).toBe(0);
    expect(audioRank({ bookId: undefined }, 'a')).toBe(1);
    expect(audioRank({ bookId: 'b' }, 'a')).toBe(2);
  });

  it('treats a legacy clip from the book source as the books own', () => {
    expect(audioRank({ bookId: undefined, sourceId: 'src' }, 'a', 'src')).toBe(0);
  });

  it('prefers the viewing books clip regardless of import order', () => {
    const a = clip('a', 'book-a', '2026-01-01');
    const b = clip('b', 'book-b', '2026-02-01');
    expect(pickSentenceAudio([a, b], 'book-b')?.id).toBe('b');
    expect(pickSentenceAudio([a, b], 'book-a')?.id).toBe('a');
  });

  it('falls back to unassigned, then earliest, when the book has none', () => {
    const legacy = clip('legacy', undefined, '2026-03-01');
    const b = clip('b', 'book-b', '2026-02-01');
    const c = clip('c', 'book-c', '2026-01-01');
    expect(pickSentenceAudio([b, c, legacy], 'book-a')?.id).toBe('legacy');
    expect(pickSentenceAudio([b, c], 'book-a')?.id).toBe('c');
    expect(pickSentenceAudio([b, c])?.id).toBe('c');
    expect(pickSentenceAudio([], 'book-a')).toBeUndefined();
  });

  it('picks per sentence in batches', () => {
    const rows = [
      { ...clip('a', 'book-a', '2026-01-01'), sentenceId: 's1' },
      { ...clip('b', 'book-b', '2026-02-01'), sentenceId: 's1' },
      { ...clip('x', 'book-b', '2026-02-01'), sentenceId: 's2' },
    ];
    const picked = pickAudioBySentence(rows, new Map([['s1', 'book-b']]));
    expect(picked.get('s1')?.id).toBe('b');
    expect(picked.get('s2')?.id).toBe('x');
  });
});

describe('translation overrides', () => {
  it('stores an override only when it differs', () => {
    expect(bookTranslationOverride('Hello', 'Hello')).toBeUndefined();
    expect(bookTranslationOverride('  ', 'Hello')).toBeUndefined();
    expect(bookTranslationOverride(undefined, 'Hello')).toBeUndefined();
    expect(bookTranslationOverride('Hi', 'Hello')).toBe('Hi');
    expect(bookTranslationOverride('Hi', '')).toBeUndefined();
  });

  it('overlays without mutating the shared sentence', () => {
    const sentence = { translation: 'Hello' };
    expect(resolveBookTranslation(sentence, { translation: 'Hi' })).toBe('Hi');
    expect(resolveBookTranslation(sentence, {})).toBe('Hello');
    expect(withBookTranslation(sentence, { translation: 'Hi' }).translation).toBe('Hi');
    expect(sentence.translation).toBe('Hello');
    expect(withBookTranslation(sentence, null)).toBe(sentence);
  });
});
