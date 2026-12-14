import { getDb } from '../database';
import type { PracticeCandidate } from '../../lib/piecePractice';

/**
 * Other sentences with stored production prep (hints), the same book first, as places to practise a weak Write
 * check piece. Read-only; skips the sentence itself.
 */
export async function getPiecePracticeCandidates(sentenceId: string, bookId: string | undefined): Promise<PracticeCandidate[]> {
  const db = getDb();
  const extras = (await db.sentenceExtras.filter((extra) => Boolean(extra.productionPrep) && extra.id !== sentenceId).toArray()).sort(
    (a, b) => Number(b.bookId === bookId) - Number(a.bookId === bookId) || a.id.localeCompare(b.id),
  );
  const sentences = await db.sentences.bulkGet(extras.map((extra) => extra.id));
  const out: PracticeCandidate[] = [];
  extras.forEach((extra, index) => {
    const sentence = sentences[index];
    if (!sentence) return;
    out.push({ sentenceId: extra.id, japanese: sentence.japanese, hints: extra.productionPrep!.hints });
  });
  return out;
}
