import type { VocabularySuggestion } from '../domain/types';
import {
  getBookSentencesForGlossing,
  updateSentenceVocabularySuggestions,
  updateSentenceVocabularySuggestionsBatch,
} from '../db/repository';
import { runPool } from './assistChunks';
import { glossWordsViaAssist } from './assistGlosses';
import type { BookGlossSentence } from './bookGlossRun';
import { parseGlosses } from './glossPrompt';
import { isGlossOnlySuggestion } from './vocabularySuggestions';

/**
 * Just-in-time glosses for the Reader's word help. The tokenizer never gives a
 * suggestion an English meaning, so a sentence that never passed through the
 * vocabulary review page shows no definitions for words without a saved meaning.
 */

/** Content words with neither a stored gloss nor a saved vocabulary meaning (the words word help would drop). */
export function suggestionsNeedingGloss(
  suggestions: readonly VocabularySuggestion[],
  savedMeanings: ReadonlyMap<string, string> = new Map(),
): VocabularySuggestion[] {
  const seen = new Set<string>();
  return suggestions.filter((item) => {
    if (item.english?.trim() || savedMeanings.get(item.expression)?.trim()) return false;
    if (!item.selectedByDefault && !isGlossOnlySuggestion(item)) return false;
    if (seen.has(item.expression)) return false;
    seen.add(item.expression);
    return true;
  });
}

/** Merge AI glosses onto matching suggestions that still have none; every other suggestion is returned untouched. */
export function applyGlosses(
  suggestions: readonly VocabularySuggestion[],
  glosses: readonly { expression: string; meaning: string }[],
): VocabularySuggestion[] {
  const byExpression = new Map(glosses.filter((gloss) => gloss.meaning?.trim()).map((gloss) => [gloss.expression, gloss.meaning.trim()]));
  return suggestions.map((item) =>
    !item.english?.trim() && byExpression.has(item.expression) ? { ...item, english: byExpression.get(item.expression)! } : item,
  );
}

type GlossableSentence = {
  id: string;
  japanese: string;
  vocabularySuggestions: readonly VocabularySuggestion[];
};

/** Ask the assistant for the sentence's missing glosses; null when there is nothing to save. */
async function glossedSuggestions(
  sentence: GlossableSentence,
  savedMeanings: ReadonlyMap<string, string>,
): Promise<VocabularySuggestion[] | null> {
  const needing = suggestionsNeedingGloss(sentence.vocabularySuggestions, savedMeanings);
  if (needing.length === 0) return null;
  const glosses = await glossWordsViaAssist(
    sentence.japanese,
    needing.map((item) => ({ expression: item.expression, reading: item.reading, surface: item.surface })),
  );
  if (glosses.length === 0) return null;
  const next = applyGlosses(sentence.vocabularySuggestions, glosses);
  if (next.every((item, index) => item === sentence.vocabularySuggestions[index])) return null;
  return next;
}

/** Ask the assistant for the sentence's missing glosses and persist them; true when any were saved. */
async function glossSentence(sentence: GlossableSentence, savedMeanings: ReadonlyMap<string, string>): Promise<boolean> {
  const next = await glossedSuggestions(sentence, savedMeanings);
  if (!next) return false;
  await updateSentenceVocabularySuggestions(sentence.id, next);
  return true;
}

const attempted = new Set<string>();

/**
 * Gloss the sentence's unglossed content words in context via the box assistant and
 * persist them on the sentence. Tries each sentence once per page load; assistant
 * unreachable or failing just leaves the words unglossed. Returns whether any gloss
 * was saved.
 */
export async function fillSentenceGlosses(
  sentence: GlossableSentence,
  savedMeanings: ReadonlyMap<string, string> = new Map(),
): Promise<boolean> {
  if (attempted.has(sentence.id)) return false;
  if (suggestionsNeedingGloss(sentence.vocabularySuggestions, savedMeanings).length === 0) return false;
  attempted.add(sentence.id);
  return glossSentence(sentence, savedMeanings);
}

/** Sentences in the book that still have content words word help would drop. */
export async function countBookSentencesNeedingGloss(bookId: string): Promise<number> {
  const { sentences, savedMeanings } = await getBookSentencesForGlossing(bookId);
  return sentences.filter((sentence) => suggestionsNeedingGloss(sentence.vocabularySuggestions, savedMeanings).length > 0).length;
}

/** The sentences (with the words to gloss) a box-side gloss run should work through. */
export async function planBookGlossRun(bookId: string): Promise<BookGlossSentence[]> {
  const { sentences, savedMeanings } = await getBookSentencesForGlossing(bookId);
  return sentences.flatMap((sentence) => {
    const needing = suggestionsNeedingGloss(sentence.vocabularySuggestions, savedMeanings);
    if (needing.length === 0) return [];
    return [
      {
        id: sentence.id,
        japanese: sentence.japanese,
        words: needing.map((item) => ({ expression: item.expression, reading: item.reading, surface: item.surface })),
      },
    ];
  });
}

/**
 * Save the glosses from a box-side run's finished replies (sentence id → raw reply). Only fills
 * words that still have no gloss, so applying the same replies again is harmless. Returns how
 * many sentences gained a gloss.
 */
export async function applyBookGlossReplies(bookId: string, replies: Readonly<Record<string, string>>): Promise<number> {
  const ids = new Set(Object.keys(replies));
  if (ids.size === 0) return 0;
  const { sentences, savedMeanings } = await getBookSentencesForGlossing(bookId);
  const updates: Array<{ sentenceId: string; suggestions: VocabularySuggestion[] }> = [];
  for (const sentence of sentences) {
    if (!ids.has(sentence.id)) continue;
    const needing = suggestionsNeedingGloss(sentence.vocabularySuggestions, savedMeanings);
    if (needing.length === 0) continue;
    const glosses = parseGlosses(replies[sentence.id]!, needing);
    if (glosses.length === 0) continue;
    const next = applyGlosses(sentence.vocabularySuggestions, glosses);
    if (next.some((item, index) => item !== sentence.vocabularySuggestions[index])) {
      updates.push({ sentenceId: sentence.id, suggestions: next });
    }
  }
  for (let at = 0; at < updates.length; at += GLOSS_SAVE_BATCH) {
    await updateSentenceVocabularySuggestionsBatch(updates.slice(at, at + GLOSS_SAVE_BATCH));
  }
  return updates.length;
}

/** Sentences saved per write: one local transaction and one sync pass per group, not per sentence. */
export const GLOSS_SAVE_BATCH = 10;

export interface BookGlossResult {
  /** Sentences that had missing glosses at the start. */
  total: number;
  /** Sentences that gained at least one gloss. */
  filled: number;
  /** Sentences the assistant returned nothing usable for (or that errored). */
  empty: number;
  cancelled: boolean;
}

/**
 * Gloss every sentence of a book that lacks glosses, one assistant call each, with
 * `concurrency` calls in flight. Each sentence is saved as it finishes, so a stop or
 * a failure keeps the work done and a rerun resumes with what is left.
 */
export async function fillBookGlosses(
  bookId: string,
  options: {
    concurrency?: number;
    isCancelled?: () => boolean;
    onProgress?: (done: number, total: number) => void;
  } = {},
): Promise<BookGlossResult> {
  const { sentences, savedMeanings } = await getBookSentencesForGlossing(bookId);
  const pending = sentences.filter((sentence) => suggestionsNeedingGloss(sentence.vocabularySuggestions, savedMeanings).length > 0);
  const result: BookGlossResult = { total: pending.length, filled: 0, empty: 0, cancelled: false };
  const isCancelled = options.isCancelled ?? (() => false);
  let done = 0;
  let buffer: Array<{ sentenceId: string; suggestions: VocabularySuggestion[] }> = [];
  const flush = async () => {
    const batch = buffer;
    buffer = [];
    if (batch.length > 0) await updateSentenceVocabularySuggestionsBatch(batch);
  };
  try {
    await runPool(
      pending,
      options.concurrency ?? 1,
      async (sentence) => {
        try {
          const next = await glossedSuggestions(sentence, savedMeanings);
          if (next) {
            buffer.push({ sentenceId: sentence.id, suggestions: next });
            result.filled += 1;
            if (buffer.length >= GLOSS_SAVE_BATCH) await flush();
          } else result.empty += 1;
        } catch {
          result.empty += 1;
        }
        done += 1;
        options.onProgress?.(done, pending.length);
      },
      isCancelled,
    );
  } finally {
    await flush();
  }
  result.cancelled = isCancelled() && done < pending.length;
  return result;
}
