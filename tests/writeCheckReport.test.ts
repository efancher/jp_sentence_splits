import { describe, expect, it } from 'vitest';

import type { PlannerSession, SentenceLearningEvent } from '../src/domain/types';
import type { ProductionAttemptDetail } from '../src/lib/productionAttempt';
import { buildWriteCheckReport } from '../src/lib/writeCheckReport';

const NOW = new Date('2026-12-14T12:00:00');
const ago = (days: number) => new Date(NOW.getTime() - days * 86400000).toISOString();
const detail = (o: Partial<ProductionAttemptDetail> = {}): ProductionAttemptDetail => ({
  prepVersion: 3, vocabHintsOpened: 0, grammarLevelOpened: 0, referenceShown: false, tries: 1, ...o,
});
const attempt = (o: Partial<SentenceLearningEvent>): SentenceLearningEvent =>
  ({ id: Math.random().toString(), visitId: 'v', bookId: 'b', sentenceId: 's1', timestamp: ago(1), action: 'production_attempt', outcome: 'got_it', production: detail(), ...o }) as SentenceLearningEvent;
const session = (steps: Record<string, unknown>[]): PlannerSession =>
  ({ id: 'p', createdAt: ago(1), updatedAt: ago(1), date: '2026-12-13', steps }) as unknown as PlannerSession;

describe('buildWriteCheckReport', () => {
  it('reports no data when nothing happened', () => {
    expect(buildWriteCheckReport([], [], NOW).hasData).toBe(false);
  });

  it('counts whole-sentence attempts by the learner rating and tracks help use and start rung', () => {
    const r = buildWriteCheckReport(
      [
        attempt({ outcome: 'got_it', production: detail({ startRung: 0 }) }),
        attempt({ outcome: 'close', production: detail({ startRung: 2, vocabHintsOpened: 2 }) }),
        attempt({ outcome: 'needed_help', production: detail({ startRung: 2, referenceShown: true, disagreed: true }) }),
        attempt({ outcome: 'got_it', timestamp: ago(60) }),
      ],
      [],
      NOW,
    );
    expect(r.attempts).toEqual({ total: 3, easy: 1, struggled: 1, neededHelp: 1 });
    expect(r.unaidedAttempts).toBe(1);
    expect(r.judgeDisagreed).toBe(1);
    expect(r.byStartRung).toEqual([{ rung: 0, attempts: 1, easy: 1 }, { rung: 2, attempts: 2, easy: 0 }]);
  });

  it('keeps piece drills and variations out of the attempt counts', () => {
    const r = buildWriteCheckReport(
      [
        attempt({ production: detail({ stage: 'pieces', pieceMarks: [{ text: 'a', known: true }, { text: 'b', known: false }] }) }),
        attempt({ production: detail({ variation: 'tense' }) }),
        attempt({}),
      ],
      [],
      NOW,
    );
    expect(r.attempts.total).toBe(1);
    expect(r.pieceDrills).toEqual({ sessions: 1, piecesKnown: 1, piecesNotYet: 1 });
    expect(r.variations).toBe(1);
  });

  it('uses each sentence latest attempt across all time for the settled count', () => {
    const r = buildWriteCheckReport(
      [
        attempt({ sentenceId: 's1', outcome: 'needed_help', timestamp: ago(90) }),
        attempt({ sentenceId: 's1', outcome: 'got_it', timestamp: ago(40) }),
        attempt({ sentenceId: 's2', outcome: 'got_it', timestamp: ago(50) }),
        attempt({ sentenceId: 's2', outcome: 'close', timestamp: ago(3) }),
      ],
      [],
      NOW,
    );
    expect(r.sentencesAttemptedAllTime).toBe(2);
    expect(r.sentencesLatestEasy).toBe(1);
  });

  it('counts planned Write check steps by status', () => {
    const r = buildWriteCheckReport(
      [],
      [session([
        { writeCheck: true, status: 'completed' },
        { writeCheck: true, status: 'skipped' },
        { writeCheck: true, status: 'pending' },
        { writeCheck: false, status: 'completed' },
      ])],
      NOW,
    );
    expect(r.planned).toEqual({ completed: 1, skipped: 1, pending: 1 });
    expect(r.hasData).toBe(true);
  });
});
