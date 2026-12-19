import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { getDb } from '../src/db/repository';
import { GrammarExplanation } from '../src/components/GrammarExplanation';

describe('GrammarExplanation', () => {
  it('shows the built-in OpenJLPT text for a matched pattern once opened, plus search links', async () => {
    render(<GrammarExplanation pattern={{ id: 'p1', canonicalName: '〜てもいい' }} />);
    // Nothing is fetched or shown until the learner opens it.
    expect(screen.queryByText(/OpenJLPT/)).toBeNull();
    fireEvent.click(screen.getByText('Known explanation'));
    await waitFor(() => expect(screen.getByText(/OpenJLPT/)).toBeTruthy());
    expect(screen.getAllByText(/〜てもいい/).length).toBeGreaterThan(0);
    const imabi = screen.getByRole('link', { name: /Imabi/ });
    expect(imabi.getAttribute('href')).toBe(`https://www.google.com/search?q=${encodeURIComponent('site:imabi.org てもいい grammar')}`);
    expect(imabi.getAttribute('target')).toBe('_blank');
  });

  it('says so and still offers the links when the pattern is not in the built-in list', async () => {
    render(<GrammarExplanation pattern={{ id: 'p2', canonicalName: 'ほにゃららの法則' }} />);
    fireEvent.click(screen.getByText('Known explanation'));
    await waitFor(() => expect(screen.getByText(/No built-in explanation/)).toBeTruthy());
    expect(screen.getByRole('link', { name: /JLPT Sensei/ })).toBeTruthy();
  });

  it('falls back to the pattern\'s own saved explanation when it is not in the built-in list', async () => {
    await getDb().grammarPatterns.put({
      id: 'p3',
      canonicalName: '〜ですね(確認・共感)',
      normalizedKey: 'ですね',
      aliases: [],
      shortMeaning: 'asks the listener to confirm',
      explanation: 'The ね invites agreement with the definition.',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    } as never);
    render(<GrammarExplanation pattern={{ id: 'p3', canonicalName: '〜ですね(確認・共感)' }} />);
    fireEvent.click(screen.getByText('Known explanation'));
    await waitFor(() => expect(screen.getByText(/invites agreement/)).toBeTruthy());
    expect(screen.queryByText(/No built-in explanation/)).toBeNull();
  });
});
