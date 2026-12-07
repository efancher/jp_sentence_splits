import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { SentenceProductionCard } from '../src/components/SentenceProductionCard';
import type { ProductionPrep } from '../src/lib/productionPrep';

const prep: ProductionPrep = {
  prompt: 'I ate breakfast.',
  context: { register: 'polite' },
  hints: [{ japanese: '朝ご飯', meaning: 'breakfast' }, { japanese: '食べた', meaning: 'ate' }],
  version: 1,
};
const sentence = { id: 's1', japanese: '朝ご飯を食べました。' };

const stageA = JSON.stringify({ interpreted_meaning: 'I ate breakfast.', literal_gloss: 'x', grammar: [], vocabulary: [], issues: [], naturalness: 'natural', ambiguities: [], confidence: 0.9 });
const stageB = JSON.stringify({
  comparison: 'same', verdict: 'fine', meaning_match: 'full', grammar_assessment: 'correct', naturalness_assessment: 'natural',
  target_grammar_assessment: 'not_applicable', positive_feedback: [], issues: [], minimal_correction: null, correction_explanation: null, confidence: 0.8,
});

function setup(judge: (prompt: string, label: string) => Promise<string>, startRung?: 0 | 1 | 2) {
  const onEvent = vi.fn();
  render(
    <SentenceProductionCard
      sentence={sentence}
      prep={prep}
      grammar={[{ name: '〜ました', template: 'V-stem + ました' }]}
      visitId="v"
      quietMode={false}
      judge={judge}
      startRung={startRung}
      onEvent={onEvent}
      onClose={() => undefined}
    />,
  );
  return onEvent;
}

describe('SentenceProductionCard', () => {
  it('opens hints one at a time and logs the learner-chosen rating with the judge verdict', async () => {
    const user = userEvent.setup();
    const onEvent = setup(async (_p, label) => (label.includes('analysis') ? stageA : stageB));
    expect(screen.queryByText('breakfast')).toBeNull();
    await user.click(screen.getByRole('button', { name: /next word/i }));
    expect(screen.getByLabelText('Word hints')).toHaveTextContent('breakfast');
    expect(screen.queryByText(/ate$/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Hint: grammar' }));
    expect(screen.getByLabelText('Grammar hints')).not.toHaveTextContent('V-stem');
    await user.type(screen.getByLabelText('Your Japanese'), '朝ご飯を食べました。');
    await user.click(screen.getByRole('button', { name: /check my japanese/i }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('This works'));
    await user.click(screen.getByRole('button', { name: /rate it/i }));
    await user.click(screen.getByRole('button', { name: 'Struggled' }));
    expect(onEvent).toHaveBeenCalledTimes(1);
    const event = onEvent.mock.calls[0]![0];
    expect(event).toMatchObject({ action: 'production_attempt', outcome: 'close', assessmentSource: 'self', learnerAnswer: '朝ご飯を食べました。' });
    expect(event.production).toMatchObject({ vocabHintsOpened: 1, grammarLevelOpened: 1, referenceShown: false, tries: 1, judge: { verdict: 'fine' } });
  });

  it('still lets the learner compare and rate when the checker is unavailable', async () => {
    const user = userEvent.setup();
    const onEvent = setup(async () => {
      throw new Error('box offline');
    });
    await user.type(screen.getByLabelText('Your Japanese'), '食べた');
    await user.click(screen.getByRole('button', { name: /check my japanese/i }));
    await waitFor(() => expect(screen.getByText(/isn.t available/)).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Show the model' }));
    await user.click(screen.getByRole('button', { name: /rate it/i }));
    await user.click(screen.getByRole('button', { name: 'Needed help' }));
    const event = onEvent.mock.calls[0]![0];
    expect(event.outcome).toBe('needed_help');
    expect(event.production.judge).toBeUndefined();
    expect(event.production.referenceShown).toBe(true);
  });

  it('opens at the placement rung and records it', async () => {
    const user = userEvent.setup();
    const onEvent = setup(async (_p, label) => (label.includes('analysis') ? stageA : stageB), 2);
    expect(screen.getByLabelText('Word hints')).toHaveTextContent('ate');
    expect(screen.getByLabelText('Grammar hints')).toHaveTextContent('V-stem');
    await user.type(screen.getByLabelText('Your Japanese'), '朝ご飯を食べました。');
    await user.click(screen.getByRole('button', { name: /check my japanese/i }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('This works'));
    await user.click(screen.getByRole('button', { name: /rate it/i }));
    await user.click(screen.getByRole('button', { name: 'Easy' }));
    expect(onEvent.mock.calls[0]![0].production).toMatchObject({ startRung: 2, vocabHintsOpened: 2, grammarLevelOpened: 2 });
  });

  it('lets the learner pick a rung: raising opens hints, lowering keeps what is open', async () => {
    const user = userEvent.setup();
    const onEvent = setup(async (_p, label) => (label.includes('analysis') ? stageA : stageB));
    const select = screen.getByLabelText('Starting support');
    await user.selectOptions(select, '1');
    expect(screen.getByLabelText('Word hints')).toHaveTextContent('ate');
    expect(screen.queryByLabelText('Grammar hints')).toBeNull();
    await user.selectOptions(select, '0');
    expect(screen.getByLabelText('Word hints')).toHaveTextContent('ate');
    await user.type(screen.getByLabelText('Your Japanese'), '食べた');
    await user.click(screen.getByRole('button', { name: /check my japanese/i }));
    await waitFor(() => expect(screen.getByRole('status')).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /rate it/i }));
    await user.click(screen.getByRole('button', { name: 'Struggled' }));
    expect(onEvent.mock.calls[0]![0].production.startRung).toBe(0);
  });

  it('offers a variation after recording, tags its attempt, and shows that model answer', async () => {
    const user = userEvent.setup();
    const onEvent = vi.fn();
    render(
      <SentenceProductionCard
        sentence={sentence}
        prep={{ ...prep, variations: [{ dimension: 'negation', prompt: 'I did not eat breakfast.', answer: '朝ご飯を食べませんでした。' }] }}
        grammar={[]}
        visitId="v"
        quietMode={false}
        judge={async (_p, label) => (label.includes('analysis') ? stageA : stageB)}
        onEvent={onEvent}
        onClose={() => undefined}
      />,
    );
    await user.click(screen.getByRole('button', { name: /rate it/i }));
    await user.click(screen.getByRole('button', { name: 'Easy' }));
    await user.click(screen.getByRole('button', { name: 'Try it with a different negation' }));
    expect(screen.getByText('I did not eat breakfast.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Starting support')).toBeNull();
    await user.click(screen.getByRole('button', { name: /rate it/i }));
    expect(screen.getByText('朝ご飯を食べませんでした。')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Easy' }));
    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(onEvent.mock.calls[0]![0].production.variation).toBeUndefined();
    expect(onEvent.mock.calls[1]![0].production.variation).toBe('negation');
  });
});
