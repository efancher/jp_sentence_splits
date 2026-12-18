/**
 * The scaffolded rungs of the Write check, above "words and grammar shown":
 *
 *   5  build it piece by piece (long sentences): write one piece at a time, each cued by its meaning
 *   4  one blank: the English prompt marks a word or phrase; the Japanese sentence shows it blanked (with its particle)
 *   3  some blanks: about half the key words and phrases, each marked in the English prompt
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
  /** The prep's English span for this hint, when it named one. */
  english?: string;
}

/** What the English prompt can be searched for: the prep's span, else the gloss itself. */
export interface EnglishTerm {
  english?: string;
  meaning: string;
}

/**
 * The words of `prompt` this term stands for: the prep's span when it is in the prompt, else the gloss (without any
 * parenthetical) when that appears there as whole words, e.g. "cream" for older prep that named no spans.
 */
export function resolveEnglish(term: EnglishTerm, prompt: string): string | undefined {
  if (term.english && findEnglish(prompt, term.english)) return term.english;
  const gloss = term.meaning.replace(/\([^)]*\)/g, '').trim();
  return gloss.length >= 3 && findEnglish(prompt, gloss, true) ? gloss : undefined;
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
    spans.push({ start, end, text: hint.japanese, meaning: hint.meaning, ...(hint.english ? { english: hint.english } : {}) });
    from = end;
  }
  return spans;
}

export interface GapSegment {
  text: string;
  /** Present when this stretch is blanked; the meaning cues the learner. */
  gap?: {
    meaning: string;
    /** The words of the English prompt this blank stands for, when the prep named them and they are in the prompt. */
    english?: string;
    /** The blank includes the particle that follows the word, so the learner supplies it too. */
    particle?: boolean;
  };
}

/** Particles that can follow a noun-like key word; two-character ones first so they win over their first character. */
const FOLLOWING_PARTICLE = /^(から|まで|より|だけ|など|でも|には|では|とも|へは|は|が|を|に|で|と|も|へ|の|や)/;
const ENDS_IN_KANJI_OR_KATAKANA = /[㐀-鿿゠-ヿ]$/;

/** The particle right after a noun-like span (it ends in kanji or katakana), when it fits before `limit`; else ''. */
function particleAfter(japanese: string, span: HintSpan, limit: number): string {
  if (!ENDS_IN_KANJI_OR_KATAKANA.test(span.text)) return '';
  const match = FOLLOWING_PARTICLE.exec(japanese.slice(span.end, limit));
  return match ? match[1]! : '';
}

/** Where `english` sits in the prompt (case-insensitive, whole words when possible), or null. */
function findEnglish(prompt: string, english: string, wholeOnly = false): [number, number] | null {
  const needle = english.trim().toLowerCase();
  if (!needle) return null;
  const haystack = prompt.toLowerCase();
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const whole = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u').exec(haystack);
  const start = whole ? whole.index : wholeOnly ? -1 : haystack.indexOf(needle);
  return start < 0 ? null : [start, start + needle.length];
}

/**
 * The sentence cut into shown text and blanks for rung 3 (about half the key words) or 4 (the last one); null when
 * nothing can be blanked. With the English `prompt`, blanks whose hint names words that are in it are preferred (and
 * must not share those words), so each blank can be marked in the English sentence; a noun-like word's following
 * particle is blanked with it.
 */
export function planGaps(japanese: string, hints: readonly ProductionHint[], rung: 3 | 4, prompt?: string): GapSegment[] | null {
  const located = locateHints(japanese, hints).map((span, index, all) => {
    const english = prompt ? resolveEnglish(span, prompt) : undefined;
    const particle = particleAfter(japanese, span, all[index + 1]?.start ?? japanese.length);
    return { span, english, particle };
  });
  // Prefer spans that can be marked in the English prompt; old preps without them fall back to every span.
  const marked = located.filter((item) => item.english);
  const pool = marked.length > 0 ? marked : located;
  if (pool.length === 0) return null;
  const count = rung === 4 ? 1 : Math.min(pool.length, Math.max(2, Math.ceil(pool.length / 2)));
  // Blank from the end, every other word, so the blanks are spread out: the last word is always one of them.
  const chosen = new Set<number>();
  const taken: Array<[number, number]> = [];
  const take = (index: number) => {
    const english = pool[index]!.english;
    const range = english && prompt ? findEnglish(prompt, english) : null;
    if (range && taken.some(([a, b]) => range[0] < b && a < range[1])) return;
    if (range) taken.push(range);
    chosen.add(index);
  };
  for (let index = pool.length - 1; chosen.size < count && index >= 0; index -= 2) take(index);
  for (let index = pool.length - 2; chosen.size < count && index >= 0; index -= 2) take(index);
  const segments: GapSegment[] = [];
  let cursor = 0;
  pool.forEach(({ span, english, particle }, index) => {
    if (!chosen.has(index)) return;
    if (span.start > cursor) segments.push({ text: japanese.slice(cursor, span.start) });
    segments.push({ text: span.text + particle, gap: { meaning: span.meaning, ...(english ? { english } : {}), ...(particle ? { particle: true } : {}) } });
    cursor = span.end + particle.length;
  });
  if (cursor < japanese.length) segments.push({ text: japanese.slice(cursor) });
  return segments;
}

export interface PromptPart {
  text: string;
  /** 0-based index of the blank this stretch of the English prompt stands for. */
  gap?: number;
}

/** The English prompt cut so each blank's words can be marked; blanks with no English span leave the prompt unmarked. */
export function markPrompt(prompt: string, segments: readonly GapSegment[]): PromptPart[] {
  const marks: Array<{ start: number; end: number; gap: number }> = [];
  segments.filter((segment) => segment.gap).forEach((segment, gap) => {
    const range = segment.gap?.english ? findEnglish(prompt, segment.gap.english) : null;
    if (range) marks.push({ start: range[0], end: range[1], gap });
  });
  marks.sort((a, b) => a.start - b.start);
  const parts: PromptPart[] = [];
  let cursor = 0;
  for (const mark of marks) {
    if (mark.start < cursor) continue;
    if (mark.start > cursor) parts.push({ text: prompt.slice(cursor, mark.start) });
    parts.push({ text: prompt.slice(mark.start, mark.end), gap: mark.gap });
    cursor = mark.end;
  }
  if (cursor < prompt.length) parts.push({ text: prompt.slice(cursor) });
  return parts;
}

/** The English prompt with the words of every term that can be found in it marked (all as blank 0); unmarked when none can. */
export function markPromptTerms(prompt: string, terms: readonly EnglishTerm[]): PromptPart[] {
  const segments: GapSegment[] = terms.map((term) => {
    const english = resolveEnglish(term, prompt);
    return { text: '', gap: { meaning: term.meaning, ...(english ? { english } : {}) } };
  });
  return markPrompt(prompt, segments).map((part) => (part.gap === undefined ? part : { text: part.text, gap: 0 }));
}

export interface Piece {
  text: string;
  /** What this piece means, from the hints inside it. */
  cue: string;
  /** What to look for in the English prompt to mark this piece (one per hint inside it). */
  terms?: EnglishTerm[];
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
    return {
      text: japanese.slice(piece.start, piece.end),
      cue: extra.length > 0 ? `${cue} (plus ${extra.join(' ')}, shown as given)` : cue,
      terms: piece.spans.map((span) => ({ meaning: span.meaning, ...(span.english ? { english: span.english } : {}) })),
    };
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
export function topRungFor(japanese: string, hints: readonly ProductionHint[], prompt?: string): Rung {
  if (planPieces(japanese, hints)) return 5;
  if (planGaps(japanese, hints, 4, prompt)) return 4;
  return 2;
}

/** The rungs the card offers for a sentence, highest first. */
export function availableRungs(japanese: string, hints: readonly ProductionHint[], prompt?: string): Rung[] {
  const top = topRungFor(japanese, hints, prompt);
  return ([5, 4, 3, 2, 1, 0] as Rung[]).filter((rung) => rung <= top);
}

/** A rung the sentence cannot show (no key words to blank, too short to build) falls to the highest one it can. */
export function clampRung(rung: Rung, japanese: string, hints: readonly ProductionHint[], prompt?: string): Rung {
  return Math.min(rung, topRungFor(japanese, hints, prompt)) as Rung;
}
