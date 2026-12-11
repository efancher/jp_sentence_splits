/**
 * Planning for repair-orphan-chapter-memberships.ts.
 *
 * "Move episode to another book" (moveChapterToBook) carries only the
 * memberships that exist when it runs. A Quick import that is still clipping
 * commits its sentences afterwards, against the import's recorded book and
 * chapter ids, so they land in the old book under a chapter that no longer
 * exists there. The reader has no section for such a chapter, so the sentences
 * (and the planner steps pointing at them) can't be found.
 *
 * Recovery: the mining import still names the episode, and the moved chapter
 * keeps its title in the new book. Pure so it is testable without credentials.
 */

export interface OrphanBook {
  id: string;
  title: string;
  chapters: { id: string; title: string }[];
}

export interface OrphanMembership {
  id: string;
  bookId: string;
  sentenceId: string;
  chapterId: string | null;
  position: number;
}

export interface OrphanImport {
  id: string;
  bookId: string;
  chapterId: string | null;
  targetBookId: string | null;
  title: string | null;
}

export interface OrphanExtras {
  id: string;
  bookId: string | null;
  chapterId: string | null;
}

export interface OrphanChapterPlan {
  fromBookId: string;
  fromChapterId: string;
  toBookId: string;
  toChapterId: string;
  title: string;
  /** Memberships to repoint, in their original order, with their new position. */
  moves: { id: string; position: number }[];
  /** Memberships whose sentence already sits in the target chapter: soft-delete. */
  duplicates: string[];
  extrasToRepoint: string[];
  importsToRepoint: string[];
}

export interface UnresolvedOrphanChapter {
  bookId: string;
  chapterId: string;
  membershipCount: number;
  reason: string;
}

export interface OrphanChapterReport {
  plans: OrphanChapterPlan[];
  unresolved: UnresolvedOrphanChapter[];
}

export function normalizeChapterTitle(title: string): string {
  return title.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

export function planOrphanChapterRepair(input: {
  books: readonly OrphanBook[];
  memberships: readonly OrphanMembership[];
  imports: readonly OrphanImport[];
  extras: readonly OrphanExtras[];
}): OrphanChapterReport {
  const { books, memberships, imports, extras } = input;
  const bookById = new Map(books.map((book) => [book.id, book]));
  const chapterIdsByBook = new Map(books.map((book) => [book.id, new Set(book.chapters.map((c) => c.id))]));

  const orphanGroups = new Map<string, OrphanMembership[]>();
  for (const row of memberships) {
    if (!row.chapterId) continue;
    const known = chapterIdsByBook.get(row.bookId);
    if (!known || known.has(row.chapterId)) continue;
    const key = `${row.bookId}\n${row.chapterId}`;
    const list = orphanGroups.get(key);
    if (list) list.push(row);
    else orphanGroups.set(key, [row]);
  }

  const maxPositionByBook = new Map<string, number>();
  for (const row of memberships) {
    maxPositionByBook.set(row.bookId, Math.max(maxPositionByBook.get(row.bookId) ?? -1, row.position));
  }

  const plans: OrphanChapterPlan[] = [];
  const unresolved: UnresolvedOrphanChapter[] = [];

  for (const [key, rows] of [...orphanGroups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const [bookId, chapterId] = key.split('\n') as [string, string];
    const fail = (reason: string) => unresolved.push({ bookId, chapterId, membershipCount: rows.length, reason });

    const related = imports.filter((item) => item.bookId === bookId && item.chapterId === chapterId);
    const titles = [...new Set(related.map((item) => normalizeChapterTitle(item.title ?? '')).filter(Boolean))];
    if (titles.length === 0) {
      fail('no mining import records this chapter');
      continue;
    }
    if (titles.length > 1) {
      fail(`mining imports disagree on the episode title (${titles.length})`);
      continue;
    }
    const title = titles[0]!;

    const candidates = books
      .filter((book) => book.id !== bookId)
      .flatMap((book) =>
        book.chapters
          .filter((chapter) => normalizeChapterTitle(chapter.title) === title)
          .map((chapter) => ({ bookId: book.id, chapterId: chapter.id })),
      );
    if (candidates.length === 0) {
      fail(`no chapter titled "${title}" in another book`);
      continue;
    }
    if (candidates.length > 1) {
      fail(`${candidates.length} chapters titled "${title}" in other books`);
      continue;
    }
    const target = candidates[0]!;

    const inTarget = new Set(
      memberships.filter((row) => row.bookId === target.bookId && row.chapterId === target.chapterId).map((row) => row.sentenceId),
    );
    const ordered = [...rows].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
    let next = (maxPositionByBook.get(target.bookId) ?? -1) + 1;
    const moves: { id: string; position: number }[] = [];
    const duplicates: string[] = [];
    for (const row of ordered) {
      if (inTarget.has(row.sentenceId)) {
        duplicates.push(row.id);
        continue;
      }
      inTarget.add(row.sentenceId); // two orphan rows for one sentence: keep the first
      moves.push({ id: row.id, position: next++ });
    }
    maxPositionByBook.set(target.bookId, next - 1);

    plans.push({
      fromBookId: bookId,
      fromChapterId: chapterId,
      toBookId: target.bookId,
      toChapterId: target.chapterId,
      title: `${bookById.get(target.bookId)?.title ?? target.bookId} / ${title}`,
      moves,
      duplicates,
      extrasToRepoint: extras.filter((row) => row.bookId === bookId && row.chapterId === chapterId).map((row) => row.id),
      importsToRepoint: related.map((item) => item.id),
    });
  }
  return { plans, unresolved };
}
