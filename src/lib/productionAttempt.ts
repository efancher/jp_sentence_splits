/**
 * Pure logic for one sentence-production attempt: the hint ladder (two
 * independent reveal tracks, vocabulary and grammar), the record stored on the
 * attempt event, and how the learner's three-button self-rating maps onto the
 * event outcome. No DB, no model calls. The judge verdict inside the record is
 * feedback only; the rating is always the learner's own choice.
 */
import type { JudgeTelemetry, JudgeVerdict, StageBReply } from './productionJudge';
import type { ProductionHint } from './productionPrep';
import type { Rung } from './productionScaffold';

/** Vocabulary hints open one at a time in sentence order; grammar opens name then structure. */
export interface HintLadder {
  vocabRevealed: number;
  /** 0 hidden, 1 pattern name(s), 2 pattern structure. */
  grammarLevel: 0 | 1 | 2;
  referenceShown: boolean;
}

export const EMPTY_LADDER: HintLadder = { vocabRevealed: 0, grammarLevel: 0, referenceShown: false };

export type LadderAction = 'vocab' | 'grammar' | 'reference';

export interface LadderLimits {
  vocabTotal: number;
  /** How many grammar levels this sentence can show: 0 when no pattern is linked. */
  grammarMax: 0 | 1 | 2;
}

/** Opens the next step of one track. A no-op when that track has nothing left. */
export function revealNext(ladder: HintLadder, action: LadderAction, limits: LadderLimits): HintLadder {
  if (action === 'vocab') {
    return ladder.vocabRevealed < limits.vocabTotal ? { ...ladder, vocabRevealed: ladder.vocabRevealed + 1 } : ladder;
  }
  if (action === 'grammar') {
    return ladder.grammarLevel < limits.grammarMax ? { ...ladder, grammarLevel: (ladder.grammarLevel + 1) as 1 | 2 } : ladder;
  }
  return ladder.referenceShown ? ladder : { ...ladder, referenceShown: true };
}

export function visibleHints(hints: readonly ProductionHint[], ladder: HintLadder): ProductionHint[] {
  return hints.slice(0, ladder.vocabRevealed);
}

export interface GrammarHintPattern {
  name: string;
  template?: string;
}

/** What the grammar track shows at the ladder's current level. */
export function grammarHintLines(patterns: readonly GrammarHintPattern[], level: 0 | 1 | 2): string[] {
  if (level === 0) return [];
  return patterns.map((pattern) => (level === 2 && pattern.template ? `${pattern.name}  (${pattern.template})` : pattern.name));
}

/** True when any support was opened, including the reference answer. */
export function usedHelp(ladder: HintLadder): boolean {
  return ladder.vocabRevealed > 0 || ladder.grammarLevel > 0 || ladder.referenceShown;
}

export type SelfRating = 'easy' | 'struggled' | 'needed_help';

export const SELF_RATING_LABELS: Record<SelfRating, string> = {
  easy: 'Easy',
  struggled: 'Struggled',
  needed_help: 'Needed help',
};

export const SELF_RATING_OUTCOME = { easy: 'got_it', struggled: 'close', needed_help: 'needed_help' } as const;

/** Stored on a `production_attempt` sentence learning event. */
export interface ProductionAttemptDetail {
  prepVersion: number;
  /** Absent when no judgement was available (box offline or replies unusable). */
  judge?: {
    version: number;
    verdict: JudgeVerdict;
    meaningMatch: StageBReply['meaningMatch'];
    grammarAssessment: StageBReply['grammarAssessment'];
    targetGrammar: StageBReply['targetGrammarAssessment'];
    telemetry: JudgeTelemetry;
    backend: string | null;
  };
  /** The learner pressed "disagree with the judge". */
  disagreed?: boolean;
  vocabHintsOpened: number;
  grammarLevelOpened: 0 | 1 | 2;
  referenceShown: boolean;
  /** Judged submissions in this attempt (a retry after feedback counts). */
  tries: number;
  /** Rung (0 blank ... 2 words and grammar shown, 3-5 gaps and pieces) the card started at; see productionPlacement.ts. */
  startRung?: Rung;
  /** Gaps or pieces whose answer was shown before the learner got them (scaffolded rungs only). */
  scaffoldShown?: number;
  /** A piece-drill session (not a whole-sentence attempt): the explicit Got it / Not yet mark per piece. Never moves placement or Write check spacing. */
  stage?: 'pieces';
  pieceMarks?: PieceMark[];
  /** Set when this was a variation follow-up (one dimension changed); such attempts never move placement or Write check timing. */
  variation?: string;
}

/** A piece mark; `viaSentenceId` is set when the piece was practised in that other sentence (the mark still counts for `text`). */
export interface PieceMark {
  text: string;
  known: boolean;
  viaSentenceId?: string;
}

export function buildAttemptDetail(input: {
  prepVersion: number;
  ladder: HintLadder;
  tries: number;
  judged?: { reply: StageBReply; telemetry: JudgeTelemetry; backend: string | null };
  disagreed?: boolean;
  startRung?: Rung;
  scaffoldShown?: number;
  variation?: string;
  pieceMarks?: PieceMark[];
}): ProductionAttemptDetail {
  const { ladder, judged } = input;
  return {
    prepVersion: input.prepVersion,
    ...(judged
      ? {
          judge: {
            version: judged.telemetry.version,
            verdict: judged.reply.verdict,
            meaningMatch: judged.reply.meaningMatch,
            grammarAssessment: judged.reply.grammarAssessment,
            targetGrammar: judged.reply.targetGrammarAssessment,
            telemetry: judged.telemetry,
            backend: judged.backend,
          },
        }
      : {}),
    ...(input.disagreed ? { disagreed: true } : {}),
    vocabHintsOpened: ladder.vocabRevealed,
    grammarLevelOpened: ladder.grammarLevel,
    referenceShown: ladder.referenceShown,
    tries: input.tries,
    ...(input.startRung !== undefined ? { startRung: input.startRung } : {}),
    ...(input.scaffoldShown ? { scaffoldShown: input.scaffoldShown } : {}),
    ...(input.variation ? { variation: input.variation } : {}),
    ...(input.pieceMarks ? { stage: 'pieces' as const, pieceMarks: input.pieceMarks } : {}),
  };
}
