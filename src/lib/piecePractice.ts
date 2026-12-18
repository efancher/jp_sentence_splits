// Piece drill practice on other sentences: a weak piece of the Write check sentence is drilled as the same key word's
// piece in a different sentence from the learner's books (like Word checks moving to another sentence). Pure helpers.
import type { ProductionHint } from './productionPrep';
import { locateHints, planPieces, type Piece } from './productionScaffold';

export interface PracticeCandidate {
  sentenceId: string;
  japanese: string;
  hints: readonly ProductionHint[];
}

/** A drill piece, optionally practised in another sentence. `text`/`cue` stay the original piece (marks are keyed by `text`). */
export interface DrillPiece extends Piece {
  practice?: { text: string; cue: string; sentenceId: string; japanese: string };
}

/** Pieces shorter than this are mostly particles and say nothing about the key word. */
const MIN_PRACTICE_CHARS = 2;

/** The piece's first hinted word (its key word), or undefined when no hint sits inside it. */
export function pieceKeyWord(piece: Piece, japanese: string, hints: readonly ProductionHint[]): string | undefined {
  const at = japanese.indexOf(piece.text);
  if (at < 0) return undefined;
  return locateHints(japanese, hints).find((span) => span.start >= at && span.end <= at + piece.text.length)?.text;
}

/**
 * For each weak piece, the shortest piece of another sentence that holds the same key word and is not the same text.
 * A sentence is used for at most one piece, so a drill spans different sentences. Pieces with no match stay as they are.
 */
export function withPracticePieces(
  pieces: readonly Piece[],
  japanese: string,
  hints: readonly ProductionHint[],
  candidates: readonly PracticeCandidate[],
): DrillPiece[] {
  const used = new Set<string>();
  const planned = candidates.map((candidate) => ({ candidate, pieces: planPieces(candidate.japanese, candidate.hints, 0) ?? [] }));
  return pieces.map((piece) => {
    const key = pieceKeyWord(piece, japanese, hints);
    if (!key) return piece;
    let best: { text: string; cue: string; sentenceId: string; japanese: string } | undefined;
    for (const { candidate, pieces: candidatePieces } of planned) {
      if (used.has(candidate.sentenceId)) continue;
      for (const other of candidatePieces) {
        if (other.text === piece.text || other.text.length < MIN_PRACTICE_CHARS) continue;
        if (pieceKeyWord(other, candidate.japanese, candidate.hints) !== key) continue;
        if (!best || other.text.length < best.text.length || (other.text.length === best.text.length && candidate.sentenceId < best.sentenceId)) {
          best = { text: other.text, cue: other.cue, sentenceId: candidate.sentenceId, japanese: candidate.japanese };
        }
      }
    }
    if (!best) return piece;
    used.add(best.sentenceId);
    return { ...piece, practice: best };
  });
}
