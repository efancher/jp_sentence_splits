/**
 * Repairs book memberships stranded under a chapter their book no longer has.
 * Cause: an episode was moved to another book (moveChapterToBook) while its
 * Quick import was still running; the import then committed its sentences
 * against the old book/chapter ids. See scripts/lib/orphanChapterMemberships.ts.
 *
 * Each orphan chapter is matched, via its mining import's title, to the one
 * same-titled chapter in another book. Its memberships are repointed there
 * (appended after that book's last position, original order kept), sentence
 * extras and the import record follow, and a membership whose sentence is
 * already in the target chapter is soft-deleted. Orphan chapters that can't be
 * matched unambiguously are listed and left alone.
 *
 * Dry-run by default; --apply required to write. Re-running finds nothing.
 * Usage: npm run repair:orphan-chapter-memberships [-- --apply]
 */
import {
  planOrphanChapterRepair,
  type OrphanBook,
  type OrphanExtras,
  type OrphanImport,
  type OrphanMembership,
} from './lib/orphanChapterMemberships';
import { parseApplyFlag, requireAuthedUser } from './lib/scriptHelpers';
import { createScriptSupabaseClient } from './lib/scriptSupabaseClient';

type SupabaseClient = Awaited<ReturnType<typeof createScriptSupabaseClient>>;
const PAGE = 1000;

async function fetchRows(supabase: SupabaseClient, table: string, columns: string, ownerId: string): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from(table)
      .select(columns)
      .eq('owner_id', ownerId)
      .is('deleted_at', null)
      .order('id', { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`Failed to fetch ${table}: ${error.message}`);
    rows.push(...((data ?? []) as unknown as Record<string, unknown>[]));
    if (!data || data.length < PAGE) break;
  }
  return rows;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);

async function updateEach(
  supabase: SupabaseClient,
  table: string,
  ownerId: string,
  updates: { id: string; values: Record<string, unknown> }[],
) {
  for (const { id, values } of updates) {
    const { error } = await supabase.from(table).update(values).eq('id', id).eq('owner_id', ownerId);
    if (error) throw new Error(`Failed to update ${table} ${id}: ${error.message}`);
  }
}

async function main() {
  const apply = parseApplyFlag(process.argv.slice(2));
  const supabase = await createScriptSupabaseClient();
  const user = await requireAuthedUser(supabase);

  const [bookRows, membershipRows, importRows, extrasRows] = await Promise.all([
    fetchRows(supabase, 'books', 'id, title, chapters', user.id),
    fetchRows(supabase, 'book_sentences', 'id, book_id, sentence_id, chapter_id, position', user.id),
    fetchRows(supabase, 'mining_imports', 'id, book_id, chapter_id, target_book_id, title', user.id),
    fetchRows(supabase, 'sentence_extras', 'id, book_id, chapter_id', user.id),
  ]);

  const books: OrphanBook[] = bookRows.map((row) => ({
    id: String(row.id),
    title: String(row.title ?? ''),
    chapters: ((row.chapters as { id: string; title?: string }[] | null) ?? []).map((c) => ({ id: c.id, title: c.title ?? '' })),
  }));
  const memberships: OrphanMembership[] = membershipRows.map((row) => ({
    id: String(row.id),
    bookId: String(row.book_id),
    sentenceId: String(row.sentence_id),
    chapterId: text(row.chapter_id),
    position: Number(row.position),
  }));
  const imports: OrphanImport[] = importRows.map((row) => ({
    id: String(row.id),
    bookId: String(row.book_id ?? ''),
    chapterId: text(row.chapter_id),
    targetBookId: text(row.target_book_id),
    title: text(row.title),
  }));
  const extras: OrphanExtras[] = extrasRows.map((row) => ({ id: String(row.id), bookId: text(row.book_id), chapterId: text(row.chapter_id) }));

  const { plans, unresolved } = planOrphanChapterRepair({ books, memberships, imports, extras });

  console.log(`${plans.length} orphan chapter(s) can be repaired:`);
  for (const plan of plans) {
    console.log(
      `  ${plan.title}\n    ${plan.fromChapterId} -> ${plan.toChapterId}: ${plan.moves.length} move, ${plan.duplicates.length} duplicate(s) to drop, ` +
        `${plan.extrasToRepoint.length} extras, ${plan.importsToRepoint.length} import record(s)`,
    );
  }
  console.log(`\n${unresolved.length} orphan chapter(s) left alone:`);
  for (const item of unresolved) {
    console.log(`  ${item.bookId} ${item.chapterId}: ${item.membershipCount} membership(s) — ${item.reason}`);
  }
  if (!apply) {
    console.log('\nDry run — nothing written. Re-run with --apply to repair the listed chapters.');
    return;
  }

  const now = new Date().toISOString();
  for (const plan of plans) {
    await updateEach(
      supabase,
      'book_sentences',
      user.id,
      plan.moves.map((move) => ({ id: move.id, values: { book_id: plan.toBookId, chapter_id: plan.toChapterId, position: move.position } })),
    );
    // Soft-delete, never a raw DELETE, so other clients learn of it through sync.
    await updateEach(supabase, 'book_sentences', user.id, plan.duplicates.map((id) => ({ id, values: { deleted_at: now } })));
    await updateEach(
      supabase,
      'sentence_extras',
      user.id,
      plan.extrasToRepoint.map((id) => ({ id, values: { book_id: plan.toBookId, chapter_id: plan.toChapterId } })),
    );
    await updateEach(
      supabase,
      'mining_imports',
      user.id,
      plan.importsToRepoint.map((id) => {
        const record = imports.find((item) => item.id === id)!;
        return {
          id,
          values: {
            book_id: plan.toBookId,
            chapter_id: plan.toChapterId,
            ...(record.targetBookId === plan.fromBookId ? { target_book_id: plan.toBookId } : {}),
          },
        };
      }),
    );
    console.log(`  repaired ${plan.title}`);
  }
  console.log('\nDone. Re-run without --apply to confirm nothing is left to repair.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
