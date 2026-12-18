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

describe('SentenceProductionCard scaffold rungs', () => {
  const gapPrep: ProductionPrep = { ...prep, prompt: 'Something was consumed early.', hints: [{ japanese: '朝ご飯', meaning: 'breakfast' }, { japanese: '食べ', meaning: 'eat' }] };
  const longSentence = { id: 's2', japanese: '昨日は友達と一緒に新しいレストランでおいしい魚を食べました。' };
  const longPrep: ProductionPrep = {
    ...prep,
    prompt: 'Yesterday I ate delicious fish at a new restaurant with a friend.',
    hints: [
      { japanese: '昨日', meaning: 'yesterday' },
      { japanese: '友達', meaning: 'friend' },
      { japanese: '新しい', meaning: 'new' },
      { japanese: 'レストラン', meaning: 'restaurant' },
      { japanese: '魚', meaning: 'fish' },
      { japanese: '食べ', meaning: 'eat' },
    ],
  };

  function renderCard(over: { sentence?: typeof sentence; prep?: ProductionPrep; startRung?: 0 | 1 | 2 | 3 | 4 | 5 }) {
    const onEvent = vi.fn();
    const judge = vi.fn(async () => stageB);
    render(
      <SentenceProductionCard
        sentence={over.sentence ?? sentence}
        prep={over.prep ?? gapPrep}
        grammar={[]}
        visitId="v"
        quietMode={false}
        judge={judge}
        startRung={over.startRung}
        onEvent={onEvent}
        onClose={() => undefined}
      />,
    );
    return { onEvent, judge };
  }

  it('fills one gap, checks it locally, and records the rung with no judge call', async () => {
    const user = userEvent.setup();
    const { onEvent, judge } = renderCard({ startRung: 4 });
    const gap = screen.getByLabelText(/Gap 1: eat/);
    await user.type(gap, 'のんだ');
    await user.click(screen.getByRole('button', { name: 'Check the gaps' }));
    expect(screen.getByText(/Not the model/)).toBeInTheDocument();
    await user.clear(gap);
    await user.type(gap, '食べ');
    await user.click(screen.getByRole('button', { name: 'Check the gaps' }));
    expect(screen.getByText('All filled in.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /rate it/i }));
    expect(screen.getByText(/You wrote/).parentElement).toHaveTextContent('朝ご飯を食べました。');
    await user.click(screen.getByRole('button', { name: 'Easy' }));
    expect(judge).not.toHaveBeenCalled();
    expect(onEvent.mock.calls[0]![0].production).toMatchObject({ startRung: 4 });
    expect(onEvent.mock.calls[0]![0].production.scaffoldShown).toBeUndefined();
  });

  it('marks the blank in the English prompt and blanks a noun with its particle', async () => {
    const user = userEvent.setup();
    const english = { ...prep, hints: [{ japanese: '朝ご飯', meaning: 'breakfast', english: 'breakfast' }] };
    const { onEvent } = renderCard({ prep: { ...english, prompt: 'I ate breakfast alone.' }, startRung: 4 });
    expect(screen.getByLabelText('Blank 1: breakfast').tagName).toBe('MARK');
    const gap = screen.getByLabelText(/Gap 1: breakfast \(with its particle\)/);
    await user.type(gap, '朝ご飯を');
    await user.click(screen.getByRole('button', { name: 'Check the gaps' }));
    expect(screen.getByText('All filled in.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /rate it/i }));
    await user.click(screen.getByRole('button', { name: 'Easy' }));
    expect(onEvent.mock.calls[0]![0].production).toMatchObject({ startRung: 4 });
  });

  it('counts gaps whose answers were shown', async () => {
    const user = userEvent.setup();
    const { onEvent } = renderCard({ startRung: 4 });
    await user.type(screen.getByLabelText(/Gap 1: eat/), 'x');
    await user.click(screen.getByRole('button', { name: 'Check the gaps' }));
    await user.click(screen.getByRole('button', { name: 'Show the gap answers' }));
    await user.click(screen.getByRole('button', { name: /rate it/i }));
    await user.click(screen.getByRole('button', { name: 'Easy' }));
    expect(onEvent.mock.calls[0]![0].production).toMatchObject({ startRung: 4, scaffoldShown: 1 });
  });

  it('builds a long sentence piece by piece, then offers the normal writing box', async () => {
    const user = userEvent.setup();
    renderCard({ sentence: longSentence, prep: longPrep, startRung: 5 });
    expect(screen.queryByLabelText('Your Japanese')).toBeNull();
    // Show every piece; the last one hands over to the normal writing box.
    for (let guard = 0; guard < 4 && screen.queryByLabelText('Your Japanese') === null; guard += 1) {
      await user.click(screen.getByRole('button', { name: 'Show this piece' }));
    }
    expect(screen.getByLabelText('Your Japanese')).toHaveValue(longSentence.japanese);
  });

  it('keeps a differing piece when the learner insists', async () => {
    const user = userEvent.setup();
    renderCard({ sentence: longSentence, prep: longPrep, startRung: 5 });
    await user.type(screen.getByLabelText('This piece in Japanese'), 'ちがう');
    await user.click(screen.getByRole('button', { name: 'Check this piece' }));
    await user.click(screen.getByRole('button', { name: 'Keep mine' }));
    expect(screen.getByLabelText('So far')).toHaveTextContent('ちがう');
  });
});

describe('SentenceProductionCard piece drill', () => {
  const drillSentence = { id: 's3', japanese: '朝ご飯を食べました。' };
  const pieces = [{ text: '朝ご飯', cue: 'breakfast' }, { text: '食べ', cue: 'eat' }];

  function renderDrill() {
    const onEvent = vi.fn();
    const onClose = vi.fn();
    render(
      <SentenceProductionCard
        sentence={drillSentence}
        prep={prep}
        grammar={[]}
        visitId="v"
        quietMode={false}
        weakPieces={pieces}
        onEvent={onEvent}
        onClose={onClose}
      />,
    );
    return { onEvent, onClose };
  }

  it('drills each weak piece, records one self-marked piece event, and holds the sentence back', async () => {
    const user = userEvent.setup();
    const { onEvent } = renderDrill();
    expect(screen.queryByLabelText('Your Japanese')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show this piece' }));
    await user.click(screen.getByRole('button', { name: 'Got it' }));
    await user.click(screen.getByRole('button', { name: 'Show this piece' }));
    await user.click(screen.getByRole('button', { name: 'Not yet' }));
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent.mock.calls[0]![0]).toMatchObject({
      action: 'production_attempt',
      outcome: 'close',
      assessmentSource: 'self',
      production: { stage: 'pieces', pieceMarks: [{ text: '朝ご飯', known: true }, { text: '食べ', known: false }] },
    });
    expect(screen.getByRole('status')).toHaveTextContent('1 marked Got it, 1 not yet');
    expect(screen.queryByLabelText('Your Japanese')).toBeNull();
  });

  it('marks the piece in the English prompt and blanks it in the Japanese sentence', async () => {
    const user = userEvent.setup();
    const onEvent = vi.fn();
    render(
      <SentenceProductionCard
        sentence={drillSentence}
        prep={{ ...prep, prompt: 'I ate breakfast alone.' }}
        grammar={[]}
        visitId="v"
        quietMode={false}
        weakPieces={[{ text: '朝ご飯', cue: 'breakfast', terms: [{ meaning: 'breakfast', english: 'breakfast' }] }]}
        onEvent={onEvent}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByLabelText('English sentence with the piece marked')).toHaveTextContent('I ate breakfast alone.');
    expect(screen.getByLabelText('English sentence with the piece marked').querySelector('mark')).toHaveTextContent('breakfast');
    const blanked = screen.getByLabelText('Sentence with the piece blanked');
    expect(blanked).toHaveTextContent('＿＿＿を食べました。');
    await user.click(screen.getByRole('button', { name: 'Show this piece' }));
    expect(blanked).toHaveTextContent('朝ご飯を食べました。');
  });

  it('lets the learner skip the drill and write the sentence', async () => {
    const user = userEvent.setup();
    const { onEvent } = renderDrill();
    await user.click(screen.getByRole('button', { name: 'Skip the pieces and write the sentence' }));
    expect(screen.getByLabelText('Your Japanese')).toBeTruthy();
    expect(onEvent).not.toHaveBeenCalled();
  });
});
