import type { PlannerSession, SentenceLearningEvent } from '../domain/types';

/**
 * "Write check" progress (the `production_attempt` events and the planner's `writeCheck` steps).
 * Pure and derived: nothing is stored, and every outcome is the learner's own Easy / Struggled /
 * Needed help rating. The judge verdict is feedback only, so it is not counted as a result here.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export interface WriteCheckReport {
  windowDays: number;
  hasData: boolean;
  /** Whole-sentence attempts (piece drills and variation follow-ups are counted apart). */
  attempts: { total: number; easy: number; struggled: number; neededHelp: number };
  /** Share of attempts where nothing was opened (no hint, no reference answer). */
  unaidedAttempts: number;
  /** Distinct sentences with at least one whole-sentence attempt, all time. */
  sentencesAttemptedAllTime: number;
  /** Sentences whose latest whole-sentence attempt (any time) was rated Easy. */
  sentencesLatestEasy: number;
  /** Attempts per starting rung inside the window (0 blank … 5 piece by piece); absent when not recorded. */
  byStartRung: { rung: number; attempts: number; easy: number }[];
  pieceDrills: { sessions: number; piecesKnown: number; piecesNotYet: number };
  variations: number;
  /** The learner pressed "disagree with the judge". */
  judgeDisagreed: number;
  planned: { completed: number; skipped: number; pending: number };
}

function isWholeAttempt(event: SentenceLearningEvent): boolean {
  return event.action === 'production_attempt' && !!event.production && !event.production.variation && event.production.stage !== 'pieces';
}

export function buildWriteCheckReport(
  events: readonly SentenceLearningEvent[],
  sessions: readonly PlannerSession[],
  now: Date = new Date(),
  windowDays = 30,
): WriteCheckReport {
  const since = now.getTime() - windowDays * DAY_MS;
  const inWindow = (iso: string) => new Date(iso).getTime() >= since;
  const production = events.filter((event) => event.action === 'production_attempt' && event.production);
  const whole = production.filter(isWholeAttempt);
  const recent = whole.filter((event) => inWindow(event.timestamp));

  const attempts = { total: recent.length, easy: 0, struggled: 0, neededHelp: 0 };
  let unaided = 0;
  const rungs = new Map<number, { attempts: number; easy: number }>();
  for (const event of recent) {
    if (event.outcome === 'got_it') attempts.easy += 1;
    else if (event.outcome === 'close') attempts.struggled += 1;
    else attempts.neededHelp += 1;
    const detail = event.production!;
    if (detail.vocabHintsOpened === 0 && detail.grammarLevelOpened === 0 && !detail.referenceShown) unaided += 1;
    if (detail.startRung !== undefined) {
      const row = rungs.get(detail.startRung) ?? { attempts: 0, easy: 0 };
      row.attempts += 1;
      if (event.outcome === 'got_it') row.easy += 1;
      rungs.set(detail.startRung, row);
    }
  }

  const latestBySentence = new Map<string, SentenceLearningEvent>();
  for (const event of whole) {
    const previous = latestBySentence.get(event.sentenceId);
    if (!previous || previous.timestamp < event.timestamp) latestBySentence.set(event.sentenceId, event);
  }

  const drills = production.filter((event) => event.production?.stage === 'pieces' && inWindow(event.timestamp));
  let piecesKnown = 0;
  let piecesNotYet = 0;
  for (const event of drills) {
    for (const mark of event.production?.pieceMarks ?? []) {
      if (mark.known) piecesKnown += 1;
      else piecesNotYet += 1;
    }
  }

  const planned = { completed: 0, skipped: 0, pending: 0 };
  for (const session of sessions) {
    if (!inWindow(session.createdAt)) continue;
    for (const step of session.steps) {
      if (!step.writeCheck) continue;
      if (step.status === 'completed') planned.completed += 1;
      else if (step.status === 'skipped') planned.skipped += 1;
      else if (step.status === 'pending' || step.status === 'active') planned.pending += 1;
    }
  }

  const variations = production.filter((event) => event.production?.variation && inWindow(event.timestamp)).length;
  const judgeDisagreed = recent.filter((event) => event.production?.disagreed).length;

  return {
    windowDays,
    hasData: production.length > 0 || planned.completed + planned.skipped + planned.pending > 0,
    attempts,
    unaidedAttempts: unaided,
    sentencesAttemptedAllTime: latestBySentence.size,
    sentencesLatestEasy: [...latestBySentence.values()].filter((event) => event.outcome === 'got_it').length,
    byStartRung: [...rungs.entries()].sort((a, b) => a[0] - b[0]).map(([rung, row]) => ({ rung, ...row })),
    pieceDrills: { sessions: drills.length, piecesKnown, piecesNotYet },
    variations,
    judgeDisagreed,
    planned,
  };
}
