import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { WordFeedbackPanel } from '../src/components/ReaderTools';
import { allAlternativeGroups, lookupWordAlternatives } from '../src/lib/wordAlternatives';

describe('word alternatives data', () => {
  it('has well-formed groups with no duplicate forms inside one group', () => {
    const ids = new Set<string>();
    for (const group of allAlternativeGroups()) {
      expect(ids.has(group.id)).toBe(false);
      ids.add(group.id);
      expect(group.label.trim()).not.toBe('');
      expect(group.contrast.trim()).not.toBe('');
      expect(group.members.length).toBeGreaterThanOrEqual(2);
      const forms = group.members.flatMap((member) => member.forms);
      expect(new Set(forms).size).toBe(forms.length);
      for (const member of group.members) {
        expect(member.forms.length).toBeGreaterThan(0);
        expect(member.note.trim()).not.toBe('');
      }
    }
  });
});

describe('lookupWordAlternatives', () => {
  it('returns the group with the tapped word separated from its alternatives', () => {
    const [set] = lookupWordAlternatives({ expression: 'えっ', surface: 'えっ' });
    expect(set?.groupId).toBe('surprise-startled');
    expect(set?.current.forms).toContain('えっ');
    expect(set?.others.map((m) => m.forms[0])).toContain('あれ');
    expect(set?.others.map((m) => m.forms[0])).not.toContain('えっ');
  });

  it('matches on the surface when the expression has no entry, and folds width variants', () => {
    expect(lookupWordAlternatives({ expression: '多分', surface: 'ﾀﾌﾞﾝ' })[0]?.groupId).toBe('probably');
    expect(lookupWordAlternatives({ expression: 'x', surface: 'たぶん' })[0]?.groupId).toBe('probably');
  });

  it('returns every group a word belongs to, up to the limit', () => {
    const sets = lookupWordAlternatives({ expression: 'あの', surface: 'あの' });
    expect(sets.map((s) => s.groupId).sort()).toEqual(['calling-attention', 'hesitation-fillers']);
    expect(lookupWordAlternatives({ expression: 'あの', surface: 'あの' }, 1)).toHaveLength(1);
  });

  it('returns nothing for ordinary content words', () => {
    expect(lookupWordAlternatives({ expression: '寝る', surface: '寝て' })).toEqual([]);
  });
});

describe('WordFeedbackPanel close alternatives', () => {
  const word = { vocabularyItemId: 'v1', surface: 'えっ', expression: 'えっ', reading: 'えっ', meaning: 'eh?' };

  it('appears only after the meaning is revealed and records nothing', async () => {
    const user = userEvent.setup();
    const records: unknown[] = [];
    render(
      <WordFeedbackPanel
        word={word}
        readingHidden
        meaningHidden
        onRecord={(...args) => records.push(args)}
        onClose={() => {}}
      />,
    );
    expect(screen.queryByRole('group', { name: 'Close alternatives' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show reading and meaning' }));
    const row = screen.getByRole('group', { name: 'Close alternatives' });
    expect(row.textContent).toContain('あれ');
    expect(records).toEqual([]);
  });

  it('shows nothing for a word with no group', async () => {
    const user = userEvent.setup();
    render(
      <WordFeedbackPanel
        word={{ ...word, surface: '寝て', expression: '寝る', meaning: 'to sleep' }}
        readingHidden
        meaningHidden
        onRecord={() => {}}
        onClose={() => {}}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Show reading and meaning' }));
    expect(screen.queryByRole('group', { name: 'Close alternatives' })).toBeNull();
  });
});
