/**
 * Placement for the "Write it in Japanese" check: how much scaffolding a
 * sentence starts with (its rung) and when it comes back. Derived entirely from
 * the sentence's `production_attempt` events; nothing is stored here and no
 * Review/FSRS is touched.
 *
 * Rungs (what is already open when the card starts):
 *   2  word hints and the grammar structure shown
 *   1  word hints shown
 *   0  blank (all hints still closed)
 *
 * A sentence starts at the top rung. After two consecutive easy attempts that
 * needed nothing beyond the starting rung, the next start drops one rung.
 * Struggling, extra hints or the model only restart that count: the rung never
 * goes back up on its own ("hints are never punished"). The learner can pick a
 * different starting rung in the card; the attempt records the rung it started
 * at, so the choice carries to the next attempt.
 */
import type { SentenceLearningEvent } from '../domain/types';
import { EMPTY_LADDER, type HintLadder, type LadderLimits, type ProductionAttemptDetail } from './productionAttempt';
import type { Rung } from './productionScaffold';

export type { Rung };

export const DEFAULT_START_RUNG: Rung = 2;
export const EASY_STREAK_TO_DROP = 2;
/** Scaffold rungs need two clean attempts, like the others: the pieces are drilled first, so this is not a quick warm-up. */
export const SCAFFOLD_EASY_STREAK_TO_DROP = 2;
/** A piece counts as known after this many consecutive explicit Got it marks. */
export const PIECE_KNOWN_STREAK = 2;
export const FIRST_SCAFFOLD_RUNG: Rung = 3;

export const RUNG_LABELS: Record<Rung, string> = {
  5: 'Build it piece by piece',
  4: 'Fill in one blank',
  3: 'Fill in the blanks',
  2: 'Words and grammar shown',
  1: 'Words shown',
  0: 'Blank',
};

/** The ladder a card opens with at a rung, within what this sentence can show. */
export function rungLadder(rung: Rung, limits: LadderLimits): HintLadder {
  if (rung === 0 || rung >= FIRST_SCAFFOLD_RUNG) return EMPTY_LADDER;
  return {
    vocabRevealed: limits.vocabTotal,
    grammarLevel: rung === 2 ? limits.grammarMax : 0,
    referenceShown: false,
  };
}

/** True when the attempt opened anything the starting rung had not already shown. */
export function neededMoreThanRung(detail: Pick<ProductionAttemptDetail, 'vocabHintsOpened' | 'grammarLevelOpened' | 'referenceShown' | 'scaffoldShown'>, rung: Rung): boolean {
  if (detail.referenceShown) return true;
  if (rung >= FIRST_SCAFFOLD_RUNG && (detail.scaffoldShown ?? 0) > 0) return true;
  if (rung < 1 && detail.vocabHintsOpened > 0) return true;
  if (rung < 2 && detail.grammarLevelOpened > 0) return true;
  return false;
}

export interface ProductionPlacement {
  /** The rung the next attempt starts at. */
  rung: Rung;
  /** Consecutive easy attempts at the current rung that needed nothing more. */
  easyStreak: number;
  attempts: number;
}

type AttemptEvent = Pick<SentenceLearningEvent, 'timestamp' | 'outcome' | 'production'>;

/** `topRung` is the highest rung this sentence can start at (see `topRungFor`); sentences with no gaps to blank stay at 2. */
export function placementFromAttempts(attempts: readonly AttemptEvent[], topRung: Rung = DEFAULT_START_RUNG): ProductionPlacement {
  // Variation follow-ups practise a changed sentence, so they say nothing about this one.
  const sorted = [...attempts].filter((event) => event.production && !event.production.variation && event.production.stage !== 'pieces').sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  let rung: Rung = topRung;
  let streak = 0;
  for (const event of sorted) {
    const detail = event.production!;
    const started = detail.startRung ?? (Math.min(rung, DEFAULT_START_RUNG) as Rung);
    if (started !== rung) streak = 0; // the learner moved the rung themselves
    rung = started;
    if (event.outcome === 'got_it' && !neededMoreThanRung(detail, rung)) {
      streak += 1;
      if (streak >= (rung >= FIRST_SCAFFOLD_RUNG ? SCAFFOLD_EASY_STREAK_TO_DROP : EASY_STREAK_TO_DROP)) {
        rung = Math.max(0, rung - 1) as Rung;
        streak = 0;
      }
    } else {
      streak = 0;
    }
  }
  return { rung, easyStreak: streak, attempts: sorted.length };
}

/** Days to wait after the latest contact, by consecutive attempts on separate days that did not need help. */
export const WRITE_CHECK_GAP_DAYS = [1, 2, 4, 8, 16, 32];

/** Ceiling for the piece-session back-off. */
export const WRITE_CHECK_MAX_GAP_DAYS = 32;

export interface WriteCheckDue {
  sentenceId: string;
  overdueDays: number;
  daysSinceContact: number;
  neededHelpLast: boolean;
  neverAttempted: boolean;
  rung: Rung;
}

function dayKey(iso: string): string {
  const date = new Date(iso);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function daysBetween(fromIso: string, now: Date): number {
  const from = new Date(fromIso);
  return Math.round((Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) - Date.UTC(from.getFullYear(), from.getMonth(), from.getDate())) / 86_400_000);
}

/**
 * Sentences whose next Write check has come due, most urgent first. `candidateIds` are sentences already known to
 * be introduced and to have production prep; this only does the timing. A sentence needs its walkthrough on record,
 * and one walked through today is never due. The first check is due the day after the walkthrough.
 */
export function sentencesDueForWriteCheck(
  events: readonly SentenceLearningEvent[],
  candidateIds: ReadonlySet<string>,
  now: Date = new Date(),
): WriteCheckDue[] {
  const bySentence = new Map<string, SentenceLearningEvent[]>();
  for (const event of events) {
    if (!candidateIds.has(event.sentenceId)) continue;
    if (event.action !== 'walkthrough_completed' && event.action !== 'production_attempt') continue;
    if (event.production?.variation) continue;
    const list = bySentence.get(event.sentenceId) ?? [];
    list.push(event);
    bySentence.set(event.sentenceId, list);
  }
  const due: WriteCheckDue[] = [];
  for (const [sentenceId, list] of bySentence) {
    if (!list.some((event) => event.action === 'walkthrough_completed')) continue;
    const sorted = [...list].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    // Piece-drill sessions are contact but not whole-sentence attempts: they never lengthen the gap.
    const attempts = sorted.filter((event) => event.action === 'production_attempt' && event.production?.stage !== 'pieces');
    let streak = 0;
    let streakDay: string | undefined;
    for (const attempt of attempts) {
      if (attempt.outcome === 'needed_help') {
        streak = 0;
        streakDay = undefined;
      } else if (dayKey(attempt.timestamp) !== streakDay) {
        streak += 1;
        streakDay = dayKey(attempt.timestamp);
      }
    }
    const daysSinceContact = daysBetween(sorted[sorted.length - 1]!.timestamp, now);
    // Piece-only sessions since the last whole-sentence write: coming back to the pieces without writing the sentence
    // should not keep it due every day, so each further such day doubles the wait.
    const lastAttemptAt = attempts[attempts.length - 1]?.timestamp ?? '';
    const pieceDays = new Set(
      sorted.filter((event) => event.production?.stage === 'pieces' && event.timestamp > lastAttemptAt).map((event) => dayKey(event.timestamp)),
    ).size;
    const baseGap = attempts.length === 0 ? 1 : WRITE_CHECK_GAP_DAYS[Math.min(streak, WRITE_CHECK_GAP_DAYS.length - 1)]!;
    const gap = Math.min(baseGap * 2 ** Math.max(0, pieceDays - 1), WRITE_CHECK_MAX_GAP_DAYS);
    if (daysSinceContact < gap) continue;
    due.push({
      sentenceId,
      overdueDays: daysSinceContact - gap,
      daysSinceContact,
      // No front-of-queue priority once the pieces have been revisited since: the retry already happened.
      neededHelpLast: attempts.length > 0 && attempts[attempts.length - 1]!.outcome === 'needed_help' && pieceDays === 0,
      neverAttempted: attempts.length === 0 && !sorted.some((event) => event.production?.stage === 'pieces'),
      rung: placementFromAttempts(attempts).rung,
    });
  }
  return due.sort(
    (a, b) => Number(b.neededHelpLast) - Number(a.neededHelpLast) || b.overdueDays - a.overdueDays || a.sentenceId.localeCompare(b.sentenceId),
  );
}

/**
 * Sentences new to writing (never attempted) go shortest first: they take the slots the new sentences already
 * held in the due order, refilled by ascending length, so overdue repeats keep their place and nothing is dropped.
 */
export function shortestNewFirst<T extends { sentenceId: string; neverAttempted: boolean }>(
  due: readonly T[],
  lengthById: ReadonlyMap<string, number>,
): T[] {
  const length = (item: T) => lengthById.get(item.sentenceId) ?? Number.MAX_SAFE_INTEGER;
  const fresh = due.filter((item) => item.neverAttempted).sort((a, b) => length(a) - length(b));
  let next = 0;
  return due.map((item) => (item.neverAttempted ? fresh[next++]! : item));
}

/** The pieces still weak: fewer than PIECE_KNOWN_STREAK consecutive Got it marks at the end of their history. */
export function weakPieces<T extends { text: string }>(events: readonly Pick<SentenceLearningEvent, 'timestamp' | 'production'>[], pieces: readonly T[]): T[] {
  const sorted = [...events].filter((event) => event.production?.stage === 'pieces').sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const streak = new Map<string, number>();
  for (const event of sorted) {
    for (const mark of event.production?.pieceMarks ?? []) streak.set(mark.text, mark.known ? (streak.get(mark.text) ?? 0) + 1 : 0);
  }
  return pieces.filter((piece) => (streak.get(piece.text) ?? 0) < PIECE_KNOWN_STREAK);
}

export function writeCheckReason(due: WriteCheckDue): string {
  if (due.neededHelpLast) return `You needed help writing this last time (${due.daysSinceContact}d ago)`;
  if (due.neverAttempted) return `Walked through ${due.daysSinceContact}d ago: can you write it in Japanese?`;
  return `Last written ${due.daysSinceContact}d ago`;
}

/**
 * Orders Write check candidates so neighbouring checks come from different grammar families, which makes the
 * learner choose the construction instead of being primed by the previous sentence. Input is most urgent first.
 * Ones that needed help last time stay at the front in their order; the rest are picked greedily: the first
 * whose family is unused (and is not `recentFamily`), else a fresh round starts. Items without a family never
 * block anything. Never drops an item.
 */
export function interleaveByFamily<T extends { family?: string; neededHelpLast?: boolean }>(
  items: readonly T[],
  recentFamily?: string,
): T[] {
  const front = items.filter((item) => item.neededHelpLast);
  const rest = items.filter((item) => !item.neededHelpLast);
  const used = new Set<string>(recentFamily ? [recentFamily] : []);
  for (const item of front) if (item.family) used.add(item.family);
  const out: T[] = [...front];
  while (rest.length > 0) {
    let index = rest.findIndex((item) => !item.family || !used.has(item.family));
    if (index < 0) {
      used.clear();
      index = 0;
    }
    const [next] = rest.splice(index, 1);
    if (next!.family) used.add(next!.family);
    out.push(next!);
  }
  return out;
}
