/**
 * The scaffolded rungs of the Write check, above "words and grammar shown":
 *
 *   5  build it piece by piece (long sentences): write one piece at a time, each cued by its meaning
 *   4  one gap: the sentence is shown with its last key word or phrase blanked
 *   3  some gaps: about half the key words and phrases blanked
 *
 * Gaps and pieces come from the production prep's hints (exact text from the sentence, in order), so no extra
 * analysis is needed. Pure: no DB, no model calls. Checking is a local, informational compare; the rating stays
 * the learner's own choice.
 */
import type { ProductionHint } from './productionPrep';

/** 0 blank, 1 words shown, 2 words and grammar shown, 3 some gaps, 4 one gap, 5 built piece by piece. */
export type Rung = 0 | 1 | 2 | 3 | 4 | 5;

/** Sentences at least this long (and with enough pieces) can be built piece by piece. */
export const LONG_SENTENCE_CHARS = 20;
export const MIN_PIECES = 3;
export const MAX_PIECES = 4;

export interface HintSpan {
  start: number;
  end: number;
  text: string;
  meaning: string;
}

/** Where each hint sits in the sentence, in order and without overlap; a hint that cannot be found is dropped. */
export function locateHints(japanese: string, hints: readonly ProductionHint[]): HintSpan[] {
  const spans: HintSpan[] = [];
  let from = 0;
  for (const hint of hints) {
    if (!hint.japanese) continue;
    const start = japanese.indexOf(hint.japanese, from);
    if (start < 0) continue;
    const end = start + hint.japanese.length;
    spans.push({ start, end, text: hint.japanese, meaning: hint.meaning });
    from = end;
  }
  return spans;
}

export interface GapSegment {
  text: string;
  /** Present when this stretch is blanked; the meaning cues the learner. */
  gap?: { meaning: string };
}

/** The sentence cut into shown text and blanks for rung 3 (about half the key words) or 4 (the last one); null when nothing can be blanked. */
export function planGaps(japanese: string, hints: readonly ProductionHint[], rung: 3 | 4): GapSegment[] | null {
  const spans = locateHints(japanese, hints);
  if (spans.length === 0) return null;
  const count = rung === 4 ? 1 : Math.min(spans.length, Math.max(2, Math.ceil(spans.length / 2)));
  // Blank from the end, every other word, so the blanks are spread out: the last word is always one of them.
  const chosen = new Set<number>();
  for (let index = spans.length - 1; chosen.size < count && index >= 0; index -= 2) chosen.add(index);
  for (let index = spans.length - 2; chosen.size < count && index >= 0; index -= 2) chosen.add(index);
  const segments: GapSegment[] = [];
  let cursor = 0;
  spans.forEach((span, index) => {
    if (!chosen.has(index)) return;
    if (span.start > cursor) segments.push({ text: japanese.slice(cursor, span.start) });
    segments.push({ text: span.text, gap: { meaning: span.meaning } });
    cursor = span.end;
  });
  if (cursor < japanese.length) segments.push({ text: japanese.slice(cursor) });
  return segments;
}

export interface Piece {
  text: string;
  /** What this piece means, from the hints inside it. */
  cue: string;
}

/** The sentence in 3-4 consecutive pieces, each starting at a key word; null when it is too short or has too few key words. */
export function planPieces(japanese: string, hints: readonly ProductionHint[], minChars: number = LONG_SENTENCE_CHARS): Piece[] | null {
  if (japanese.length < minChars) return null;
  const spans = locateHints(japanese, hints);
  if (spans.length < MIN_PIECES) return null;
  let pieces = spans.map((span, index) => ({
    start: index === 0 ? 0 : span.start,
    end: index === spans.length - 1 ? japanese.length : spans[index + 1]!.start,
    cues: [span.meaning],
    spans: [span],
  }));
  const size = (index: number) => pieces[index]!.end - pieces[index]!.start + pieces[index + 1]!.end - pieces[index + 1]!.start;
  while (pieces.length > MAX_PIECES) {
    // Merge the shortest adjacent pair.
    let best = 0;
    for (let index = 1; index < pieces.length - 1; index += 1) if (size(index) < size(best)) best = index;
    const merged = {
      start: pieces[best]!.start,
      end: pieces[best + 1]!.end,
      cues: [...pieces[best]!.cues, ...pieces[best + 1]!.cues],
      spans: [...pieces[best]!.spans, ...pieces[best + 1]!.spans],
    };
    pieces = [...pieces.slice(0, best), merged, ...pieces.slice(best + 2)];
  }
  return pieces.map((piece) => {
    const extra = unglossedText(japanese, piece.start, piece.end, piece.spans);
    const cue = piece.cues.join(', ');
    // The piece is checked against its whole text, so the cue must account for all of it.
    return { text: japanese.slice(piece.start, piece.end), cue: extra.length > 0 ? `${cue} (plus ${extra.join(' ')}, shown as given)` : cue };
  });
}

const PUNCTUATION_ONLY = /^[\s、。，．,.!?！？「」『』（）()・…ー〜~]*$/;
const HIRAGANA_ONLY = /^[ぁ-ゟ]*$/;
/** Hiragana stretches up to this long are taken to be particles or endings the learner can supply without a cue. */
const MAX_UNCUED_KANA = 3;

/** Stretches of `[start, end)` that no hint glosses and that are more than punctuation or a short particle (e.g. an unhinted noun). */
function unglossedText(japanese: string, start: number, end: number, spans: readonly HintSpan[]): string[] {
  const found: string[] = [];
  let cursor = start;
  const check = (to: number) => {
    const text = japanese.slice(cursor, to).replace(/^[、。，．,\s]+|[、。，．,\s]+$/g, '');
    if (!PUNCTUATION_ONLY.test(text) && !(HIRAGANA_ONLY.test(text) && text.length <= MAX_UNCUED_KANA)) found.push(text);
  };
  for (const span of spans) {
    if (span.start > cursor) check(span.start);
    cursor = Math.max(cursor, span.end);
  }
  if (cursor < end) check(end);
  return found;
}

/** The highest rung this sentence can start at: 5 when it can be built in pieces, 4 when it has a gap to fill, else 2. */
export function topRungFor(japanese: string, hints: readonly ProductionHint[]): Rung {
  if (planPieces(japanese, hints)) return 5;
  if (planGaps(japanese, hints, 4)) return 4;
  return 2;
}

/** The rungs the card offers for a sentence, highest first. */
export function availableRungs(japanese: string, hints: readonly ProductionHint[]): Rung[] {
  const top = topRungFor(japanese, hints);
  return ([5, 4, 3, 2, 1, 0] as Rung[]).filter((rung) => rung <= top);
}

/** A rung the sentence cannot show (no key words to blank, too short to build) falls to the highest one it can. */
export function clampRung(rung: Rung, japanese: string, hints: readonly ProductionHint[]): Rung {
  return Math.min(rung, topRungFor(japanese, hints)) as Rung;
}
