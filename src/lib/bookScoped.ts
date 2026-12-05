import type { BookSentence, Sentence, SentenceAudio } from '../domain/types';

/**
 * A sentence is shared across books (id = hash of its normalized Japanese) but
 * its recording and, optionally, its translation belong to the book it was
 * imported for. These helpers resolve the book-appropriate version.
 */

/**
 * Pick the clip to play. Prefers one imported for `bookId`, then a legacy clip
 * with no book recorded, then any other (so a sentence never loses its audio
 * just because the viewing context has none of its own). Ties break on the
 * earliest import so the choice is stable. With no `bookId`, a clip that has a
 * real recording is preferred over a blob-less placeholder.
 */
export function audioRank(
  audio: Pick<SentenceAudio, 'bookId'> & Partial<Pick<SentenceAudio, 'sourceId'>>,
  bookId?: string | null,
  sourceId?: string | null,
): 0 | 1 | 2 {
  // A clip from the viewing book's own source counts as the book's even on legacy rows with no bookId.
  const ownSource = Boolean(sourceId) && audio.sourceId === sourceId;
  if ((bookId && audio.bookId === bookId) || ownSource) return 0;
  return audio.bookId ? 2 : 1;
}

export function pickSentenceAudio<
  T extends Pick<SentenceAudio, 'bookId' | 'importedAt'> & Partial<Pick<SentenceAudio, 'sourceId'>>,
>(audios: readonly T[], bookId?: string | null, sourceId?: string | null): T | undefined {
  let best: T | undefined;
  let bestRank = Infinity;
  for (const audio of audios) {
    const rank = audioRank(audio, bookId, sourceId);
    if (
      rank < bestRank ||
      (rank === bestRank && best && audio.importedAt < best.importedAt)
    ) {
      best = audio;
      bestRank = rank;
    }
  }
  return best;
}

/** Group clips by sentence id for batch resolution. */
export function groupAudioBySentence<T extends Pick<SentenceAudio, 'sentenceId'>>(
  audios: readonly T[],
): Map<string, T[]> {
  const bySentence = new Map<string, T[]>();
  for (const audio of audios) {
    const list = bySentence.get(audio.sentenceId);
    if (list) list.push(audio);
    else bySentence.set(audio.sentenceId, [audio]);
  }
  return bySentence;
}

/** The translation to show for a sentence in a given book. */
export function resolveBookTranslation(
  sentence: Pick<Sentence, 'translation'>,
  membership?: Pick<BookSentence, 'translation'> | null,
): string {
  return membership?.translation?.trim() ? membership.translation : sentence.translation;
}

/**
 * The per-book override to store for an imported translation: undefined when it
 * adds nothing (blank, or identical to the shared sentence's translation).
 */
export function bookTranslationOverride(
  importedTranslation: string | undefined,
  sharedTranslation: string | undefined,
): string | undefined {
  const next = importedTranslation?.trim();
  if (!next) return undefined;
  if (!sharedTranslation?.trim() || next === sharedTranslation.trim()) return undefined;
  return next;
}

/**
 * One clip per sentence. `bookIdBySentence` supplies the viewing book for each
 * sentence (e.g. the membership the caller already chose); without it the
 * earliest-imported clip wins, deterministically.
 */
export function pickAudioBySentence<T extends Pick<SentenceAudio, 'sentenceId' | 'bookId' | 'importedAt'>>(
  audios: readonly T[],
  bookIdBySentence?: ReadonlyMap<string, string>,
): Map<string, T> {
  const out = new Map<string, T>();
  for (const [sentenceId, list] of groupAudioBySentence(audios)) {
    const picked = pickSentenceAudio(list, bookIdBySentence?.get(sentenceId));
    if (picked) out.set(sentenceId, picked);
  }
  return out;
}

/** A copy of the sentence showing this book's translation (the same object when there is no override). Read-only overlay: never persist it. */
export function withBookTranslation<T extends Pick<Sentence, 'translation'>>(
  sentence: T,
  membership?: Pick<BookSentence, 'translation'> | null,
): T {
  const translation = resolveBookTranslation(sentence, membership);
  return translation === sentence.translation ? sentence : { ...sentence, translation };
}
