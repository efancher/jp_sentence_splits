import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { Sentence } from '../src/domain/types';
import { ShadowSentenceText } from '../src/pages/ShadowPage';

const sentence = {
  japanese: '猫が好き',
  inlineReading: '猫[ねこ]が好[す]き',
  readingOnly: 'ねこがすき',
  vocabularySuggestions: [
    { expression: '猫', start: 0, end: 1 },
    { expression: '好き', start: 2, end: 4 },
  ],
} as unknown as Sentence;

describe('ShadowSentenceText follows the reader text mode', () => {
  it('shows plain kanji in plain mode', () => {
    const { container } = render(<ShadowSentenceText sentence={sentence} mode="plain" known={new Set()} highlight={null} />);
    expect(container.textContent).toBe('猫が好き');
    expect(container.querySelector('ruby')).toBeNull();
  });

  it('shows furigana on every kanji word in furigana mode', () => {
    const { container } = render(<ShadowSentenceText sentence={sentence} mode="furigana" known={new Set()} highlight={null} />);
    expect(container.querySelectorAll('ruby')).toHaveLength(2);
  });

  it('drops furigana for known words in new-word mode', () => {
    const { container } = render(<ShadowSentenceText sentence={sentence} mode="new" known={new Set(['猫'])} highlight={null} />);
    expect(container.querySelectorAll('ruby')).toHaveLength(1);
  });

  it('shows the reading only in reading mode and keeps the phrase highlight in plain mode', () => {
    const reading = render(<ShadowSentenceText sentence={sentence} mode="reading" known={new Set()} highlight={null} />);
    expect(reading.container.textContent).toBe('ねこがすき');
    const marked = render(<ShadowSentenceText sentence={sentence} mode="plain" known={new Set()} highlight={{ start: 2, end: 4 }} />);
    expect(marked.getByTestId('phrase-highlight').textContent).toBe('好き');
  });
});
