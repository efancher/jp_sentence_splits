import { describe, expect, it } from 'vitest';

import { planOrphanChapterRepair, type OrphanBook, type OrphanMembership } from '../scripts/lib/orphanChapterMemberships';

const books: OrphanBook[] = [
  { id: 'slow', title: 'Slow Japanese', chapters: [{ id: 'live', title: 'Episode 1' }] },
  { id: 'pod', title: 'Podcast', chapters: [{ id: 'new17', title: 'Ep.17 ワクワク ' }] },
];
const member = (id: string, bookId: string, sentenceId: string, chapterId: string | null, position: number): OrphanMembership => ({
  id,
  bookId,
  sentenceId,
  chapterId,
  position,
});
const imports = [{ id: 'imp', bookId: 'slow', chapterId: 'old17', targetBookId: 'slow', title: 'Ep.17  ワクワク' }];

describe('planOrphanChapterRepair', () => {
  it('moves stranded memberships to the same-titled chapter, appended in order', () => {
    const report = planOrphanChapterRepair({
      books,
      memberships: [
        member('a', 'slow', 's2', 'old17', 4021),
        member('b', 'slow', 's1', 'old17', 4020),
        member('keep', 'slow', 's9', 'live', 1),
        member('dup', 'slow', 's3', 'old17', 4022),
        member('there', 'pod', 's3', 'new17', 7),
      ],
      imports,
      extras: [{ id: 's1', bookId: 'slow', chapterId: 'old17' }, { id: 's9', bookId: 'slow', chapterId: 'live' }],
    });
    expect(report.unresolved).toEqual([]);
    expect(report.plans).toHaveLength(1);
    const plan = report.plans[0]!;
    expect(plan).toMatchObject({ fromBookId: 'slow', toBookId: 'pod', toChapterId: 'new17', duplicates: ['dup'], extrasToRepoint: ['s1'], importsToRepoint: ['imp'] });
    expect(plan.moves).toEqual([{ id: 'b', position: 8 }, { id: 'a', position: 9 }]);
  });

  it('leaves a chapter alone when no import names it or the title is ambiguous', () => {
    const memberships = [member('a', 'slow', 's1', 'old17', 1), member('b', 'slow', 's2', 'other', 2)];
    const report = planOrphanChapterRepair({
      books: [...books, { id: 'pod2', title: 'Second', chapters: [{ id: 'x', title: 'Ep.17 ワクワク' }] }],
      memberships,
      imports,
      extras: [],
    });
    expect(report.plans).toEqual([]);
    expect(report.unresolved.map((item) => [item.chapterId, item.reason])).toEqual([
      ['old17', '2 chapters titled "Ep.17 ワクワク" in other books'],
      ['other', 'no mining import records this chapter'],
    ]);
  });

  it('finds nothing once the memberships are repaired', () => {
    const report = planOrphanChapterRepair({ books, memberships: [member('a', 'pod', 's1', 'new17', 1)], imports, extras: [] });
    expect(report).toEqual({ plans: [], unresolved: [] });
  });
});
