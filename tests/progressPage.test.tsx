import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router-dom';

import { ensureSettings, resetDbForTests } from '../src/db/database';
import { getDb } from '../src/db/repository';
import { createId } from '../src/lib/ids';
import { ProgressPage } from '../src/pages/ProgressPage';
import { withAppProviders } from '../src/test/providers';

function renderProgressPage() {
  return render(
    withAppProviders(
      <MemoryRouter>
        <ProgressPage />
      </MemoryRouter>,
    ),
  );
}

const FSRS_REVIEW = {
  due: '2026-10-01T00:00:00.000Z',
  stability: 10,
  difficulty: 5,
  elapsedDays: 0,
  scheduledDays: 5,
  learningSteps: 0,
  reps: 3,
  lapses: 0,
  state: 'review' as const,
};

describe('ProgressPage', () => {
  beforeEach(async () => {
    resetDbForTests(`progress-page-${createId('db')}`);
    await ensureSettings();
  });

  it('prompts for data when there is no history', async () => {
    renderProgressPage();
    expect(await screen.findByText(/Nothing to report yet/)).toBeInTheDocument();
  });

  it('summarises recall success from logged card reviews', async () => {
    const db = getDb();
    const now = new Date().toISOString();
    await db.studyItems.add({
      id: 'si-1',
      subjectType: 'sentence',
      subjectId: 'sent-1',
      activityType: 'reading_in_context',
      fsrsState: FSRS_REVIEW,
      createdAt: now,
      updatedAt: now,
    });
    await db.reviews.bulkAdd([
      { id: 'r-1', studyItemId: 'si-1', timestamp: now, rating: 'good', source: 'scheduled_review' },
      { id: 'r-2', studyItemId: 'si-1', timestamp: now, rating: 'again', source: 'scheduled_review' },
    ]);

    renderProgressPage();

    expect(await screen.findByText('Recall success (all time)')).toBeInTheDocument();
    expect(screen.getAllByText('50%').length).toBeGreaterThanOrEqual(1);
  });

  it('shows the Write check panel with the learner ratings', async () => {
    const db = getDb();
    const at = new Date(Date.now() - 86_400_000).toISOString();
    const production = { prepVersion: 3, vocabHintsOpened: 0, grammarLevelOpened: 0, referenceShown: false, tries: 1, startRung: 0 };
    await db.sentenceLearningEvents.bulkAdd([
      { id: 'w1', visitId: 'v1', bookId: 'book-1', sentenceId: 'sent-1', action: 'production_attempt', timestamp: at, outcome: 'got_it', production },
      { id: 'w2', visitId: 'v2', bookId: 'book-1', sentenceId: 'sent-2', action: 'production_attempt', timestamp: at, outcome: 'needed_help', production },
    ] as never);

    renderProgressPage();

    expect(await screen.findByRole('region', { name: 'Write check' })).toBeInTheDocument();
    expect(await screen.findByText(/Write check \(last 30 days\)/)).toBeInTheDocument();
  });

  it('shows what followed a reader follow-up offer, with random draws separated from rule picks', async () => {
    const db = getDb();
    const at = Date.now() - 2 * 86_400_000;
    const base = { bookId: 'book-1', sentenceId: 'sent-1' };
    await db.sentenceLearningEvents.bulkAdd([
      { id: 'e1', visitId: 'v1', action: 'follow_up_offer', timestamp: new Date(at).toISOString(), target: { kind: 'expression', key: 'followup:tiles:random', label: 'listening' }, ...base },
      { id: 'e2', visitId: 'v1', action: 'target_practice', timestamp: new Date(at + 60_000).toISOString(), outcome: 'got_it', target: { kind: 'expression', key: 'eartiles:sent-1', label: 'Ear tiles' }, ...base },
      { id: 'e3', visitId: 'v2', action: 'gist_check', timestamp: new Date(at + 86_400_000).toISOString(), outcome: 'got_it', ...base },
    ] as never);

    renderProgressPage();

    expect(await screen.findByText('After a follow-up offer')).toBeInTheDocument();
    expect(await screen.findByText('Ear tiles (listening) — random draw')).toBeInTheDocument();
    expect(screen.getByText(/1 opened · next Read check: 1\/1 got it/)).toBeInTheDocument();
  });
});
