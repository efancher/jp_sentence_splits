/**
 * Stamps `reference_audio.book_id` on legacy clips imported before audio became
 * per-book, so a sentence shared by several books resolves each book's own
 * recording (src/lib/bookScoped.ts `pickSentenceAudio`).
 *
 * A clip's `source_id` identifies the recording it was cut from; the book
 * imported from that source has `books.source_key = 'shadowing:<source_id>'`.
 * A source maps to a book only when exactly one live book carries that key;
 * ambiguous or unmatched sources are reported and left unassigned (readers
 * treat unassigned clips as a fallback, so nothing breaks).
 *
 * Also reports how many sentences belong to more than one book (the cases the
 * split matters for). Per-book translation overrides are NOT backfilled: the
 * shared sentence kept only one translation, so the others are unrecoverable.
 *
 * Usage:
 *   npm run backfill:reference-audio-book-id           # dry run
 *   npm run backfill:reference-audio-book-id -- --apply
 */
import { fetchAll, parseApplyFlag, requireAuthedUser } from './lib/scriptHelpers';
import { createScriptSupabaseClient } from './lib/scriptSupabaseClient';

const PREFIX = 'shadowing:';

async function main() {
  const apply = parseApplyFlag(process.argv.slice(2));
  const supabase = await createScriptSupabaseClient();
  const user = await requireAuthedUser(supabase);

  const books = await fetchAll(
    supabase,
    'books',
    'id, title, source_key',
    user.id,
    (row) => ({
      id: String(row.id),
      title: String(row.title),
      sourceKey: (row.source_key as string | null) ?? undefined,
    }),
  );
  const booksBySource = new Map<string, typeof books>();
  for (const book of books) {
    if (!book.sourceKey?.startsWith(PREFIX)) continue;
    const sourceId = book.sourceKey.slice(PREFIX.length);
    const list = booksBySource.get(sourceId);
    if (list) list.push(book);
    else booksBySource.set(sourceId, [book]);
  }

  const clips = await fetchAll(
    supabase,
    'reference_audio',
    'id, sentence_id, source_id, book_id',
    user.id,
    (row) => ({
      id: String(row.id),
      sentenceId: String(row.sentence_id ?? ''),
      sourceId: String(row.source_id ?? ''),
      bookId: (row.book_id as string | null) ?? undefined,
    }),
  );

  const memberships = await fetchAll(
    supabase,
    'book_sentences',
    'id, book_id, sentence_id',
    user.id,
    (row) => ({ bookId: String(row.book_id), sentenceId: String(row.sentence_id) }),
  );
  const booksPerSentence = new Map<string, Set<string>>();
  for (const m of memberships) {
    const set = booksPerSentence.get(m.sentenceId) ?? new Set<string>();
    set.add(m.bookId);
    booksPerSentence.set(m.sentenceId, set);
  }
  const shared = [...booksPerSentence.values()].filter((s) => s.size > 1).length;
  console.log(
    `${shared} of ${booksPerSentence.size} sentences belong to more than one book.`,
  );

  // Shared sentences whose membership in a book has no clip stamped for that
  // book: these need a re-cut from the book's own source (see
  // backfill-missing-sentence-audio.ts / recut-reference-clips-to-spans.ts).
  const clipBooks = new Map<string, Set<string>>();
  for (const clip of clips) {
    if (!clip.bookId) continue;
    const set = clipBooks.get(clip.sentenceId) ?? new Set<string>();
    set.add(clip.bookId);
    clipBooks.set(clip.sentenceId, set);
  }
  const titleById = new Map(books.map((b) => [b.id, b.title]));
  const missingPerBook: string[] = [];
  for (const [sentenceId, bookIds] of booksPerSentence) {
    if (bookIds.size < 2) continue;
    for (const bookId of bookIds) {
      if (!clipBooks.get(sentenceId)?.has(bookId)) {
        missingPerBook.push(`${sentenceId} in "${titleById.get(bookId) ?? bookId}"`);
      }
    }
  }
  console.log(`${missingPerBook.length} shared-sentence memberships have no clip of their own book.`);
  for (const line of missingPerBook.slice(0, 40)) console.log(`  ${line}`);

  const unassigned = clips.filter((clip) => !clip.bookId);
  console.log(`${unassigned.length} of ${clips.length} clips have no book_id.`);

  const bySource = new Map<string, number>();
  for (const clip of unassigned) {
    bySource.set(clip.sourceId, (bySource.get(clip.sourceId) ?? 0) + 1);
  }

  let assignable = 0;
  const updates: Array<{ sourceId: string; bookId: string; count: number }> = [];
  for (const [sourceId, count] of bySource) {
    const candidates = booksBySource.get(sourceId) ?? [];
    if (candidates.length === 1) {
      updates.push({ sourceId, bookId: candidates[0]!.id, count });
      assignable += count;
      console.log(`  ${count} clips: source ${sourceId} -> "${candidates[0]!.title}"`);
    } else {
      console.log(
        `  ${count} clips: source ${sourceId} left unassigned (${candidates.length} matching books)`,
      );
    }
  }
  console.log(`${assignable} clips assignable.`);

  if (!apply) {
    console.log('Dry run — pass --apply to write.');
    return;
  }

  for (const update of updates) {
    const { error } = await supabase
      .from('reference_audio')
      .update({ book_id: update.bookId })
      .eq('owner_id', user.id)
      .eq('source_id', update.sourceId)
      .is('book_id', null)
      .is('deleted_at', null);
    if (error) throw new Error(`Update failed for source ${update.sourceId}: ${error.message}`);
  }
  console.log(`Updated ${updates.length} source group(s).`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
