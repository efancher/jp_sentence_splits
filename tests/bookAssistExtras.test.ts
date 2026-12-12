import { beforeEach, describe, expect, it } from 'vitest';

import { resetDbForTests } from '../src/db/database';
import { commitSeriesEpisodeImport, getDb } from '../src/db/repository';
import { planBookAssistExtras, saveBookAssistExtras, type BookExtrasRunSnapshot } from '../src/lib/bookAssistExtras';
import { buildExtraPrompt } from '../src/lib/assistExtras';
import { planBookExtraTasks } from '../src/lib/bookAssistRun';
import { buildShadowingPreview } from '../src/lib/shadowingImport';
import { PRODUCTION_PREP_VERSION } from '../src/lib/productionPrep';

const NOW = '2026-10-12T00:00:00.000Z';
const LINES = ['昨日は二つ持ってきました。', 'もう一つは紙です。', '便利ですよ。'];

const sentences = (n: number) => Array.from({ length: n }, (_, i) => ({ handle: i + 1, japanese: `文${i + 1}`, translation: `S${i + 1}` }));

describe('planBookExtraTasks', () => {
  it('batches selected sentences in book order, gaps included, capped by range size', () => {
    const tasks = planBookExtraTasks(sentences(10), { walkthroughs: [1, 2, 3, 7, 9, 10], structure: [4, 5, 6] }, 4);
    expect(tasks.map((t) => [t.kind, t.from, t.to, t.handles])).toEqual([
      ['structure', 4, 6, undefined],
      ['walkthroughs', 1, 7, [1, 2, 3, 7]],
      ['walkthroughs', 9, 10, undefined],
    ]);
    expect(tasks[1]!.id).toMatch(/^walkthroughs:1-7~/);
    expect(tasks[2]!.id).toBe('walkthroughs:9-10');
  });

  it('uses 10-sentence calls for every extra, and never sends walkthroughs in larger calls', () => {
    const all = Array.from({ length: 100 }, (_, i) => i + 1);
    const tasks = planBookExtraTasks(sentences(100), { walkthroughs: all, structure: all });
    expect(tasks.filter((t) => t.kind === 'walkthroughs')).toHaveLength(10);
    expect(tasks.filter((t) => t.kind === 'structure')).toHaveLength(10);
    const wide = planBookExtraTasks(sentences(100), { walkthroughs: all, structure: all }, 50);
    expect(wide.filter((t) => t.kind === 'walkthroughs')).toHaveLength(10);
    expect(wide.filter((t) => t.kind === 'structure')).toHaveLength(2);
  });

  it('prompts only for the chosen sentences, each with neighbours as context', () => {
    const [task] = planBookExtraTasks(sentences(30), { structure: [5, 20] });
    const prompt = buildExtraPrompt(task!, sentences(30));
    expect(prompt).toContain('S5, S20');
    expect(prompt).toContain('\nS5 文5');
    expect(prompt).toContain('(context) S2 文2');
    expect(prompt).toContain('(context) S7 文7');
    expect(prompt).not.toContain('S10 文10');
    expect(prompt).toContain('\n...\n');
  });

  it('ignores handles outside the book and keeps neighbours as context', () => {
    const [task] = planBookExtraTasks(sentences(5), { structure: [3, 99] });
    expect(task).toMatchObject({ id: 'structure:3-3', shownFrom: 0, shownTo: 4, coveredFrom: 2, coveredTo: 2 });
  });
});

describe('book extras plan + save', () => {
  let bookId = '';
  let ids: string[] = [];

  beforeEach(async () => {
    await resetDbForTests();
    const preview = buildShadowingPreview(
      { id: 'ep', type: 'other', title: 'Ep' },
      { format: 'japanese-shadowing-package', version: 2 as const, createdAt: NOW, generator: { name: 't', version: '1' } },
      LINES.map((japanese, index) => ({ id: `ep-${index}`, japanese, startMs: 0, endMs: 1000, tags: [], transcriptStatus: 'verified' as const })),
      [],
      [],
    );
    ({ bookId } = await commitSeriesEpisodeImport({ seriesId: 'se', seriesTitle: 'S', episodeTitle: 'Ep', sourceId: 'src', sourceDate: NOW, preview }));
    ids = (await planBookAssistExtras(bookId)).sentences.map((s) => s.id);
  });

  it('saves walkthroughs onto the right chapter and leaves unselected sentences alone', async () => {
    const reply = JSON.stringify({
      version: 2,
      walkthroughs: { S2: { natural: 'The other one is paper.', steps: [{ text: '紙', gloss: 'paper', explanation: 'the item' }] } },
    });
    const snapshot: BookExtrasRunSnapshot = { bookId, sentenceIds: ids, kinds: { walkthroughs: { handles: [2], replaceHandles: [] } } };
    const result = await saveBookAssistExtras(snapshot, { 'walkthroughs:2-2': reply });
    expect(result.saved.walkthroughs).toBe(1);
    const plan = await planBookAssistExtras(bookId);
    expect(plan.kinds.walkthroughs.existing.map((e) => e.handle)).toEqual([2]);
    expect(plan.kinds.walkthroughs.missing).toEqual([1, 3]);
    expect(plan.kinds.walkthroughs.outdated).toEqual([]);
  });

  it('flags an existing walkthrough saved in an older format as outdated', async () => {
    const reply = JSON.stringify({
      walkthroughs: { S2: { natural: 'The other one is paper.', steps: [{ text: '紙', gloss: 'paper', explanation: 'the item' }] } },
    });
    await saveBookAssistExtras({ bookId, sentenceIds: ids, kinds: { walkthroughs: { handles: [2], replaceHandles: [] } } }, { 'walkthroughs:2-2': reply });
    const row = (await getDb().sentenceExtras.get(ids[1]!))!;
    await getDb().sentenceExtras.put({ ...row, contextWalkthrough: { ...row.contextWalkthrough!, version: 2 } });
    const plan = await planBookAssistExtras(bookId);
    expect(plan.kinds.walkthroughs.outdated).toEqual([2]);
    expect(plan.kinds.walkthroughs.existing[0]!.summary).toMatch(/^older format/);
  });

  it('saves production prep onto the sentence extras and marks it present', async () => {
    const reply = ['=== Sentence 2 ===', 'PROMPT: The other one is paper.', 'REGISTER: polite', 'HINT: 紙 | paper'].join('\n');
    const snapshot: BookExtrasRunSnapshot = { bookId, sentenceIds: ids, kinds: { production: { handles: [1, 2], replaceHandles: [] } } };
    const result = await saveBookAssistExtras(snapshot, { 'production:1-3': reply });
    expect(result.saved.production).toBe(1);
    const row = (await getDb().sentenceExtras.get(ids[1]!))!;
    expect(row.productionPrep).toMatchObject({ prompt: 'The other one is paper.', version: PRODUCTION_PREP_VERSION, context: { register: 'polite' } });
    const plan = await planBookAssistExtras(bookId);
    expect(plan.kinds.production.existing.map((e) => e.handle)).toEqual([2]);
    expect(plan.kinds.production.missing).toEqual([1, 3]);
  });
});

describe('constructionChecked', () => {
  it('counts an empty draft as looked at, but not a missing or all-invalid one', async () => {
    const { constructionChecked } = await import('../src/lib/phraseConstruction');
    const layer = { text: '好きです', start: 0, end: 4 } as never;
    const stale = { text: '嫌いです', start: 0, end: 4 } as never;
    expect(constructionChecked('好きです', undefined)).toBe(false);
    expect(constructionChecked('好きです', [])).toBe(true);
    expect(constructionChecked('好きです', [layer])).toBe(true);
    expect(constructionChecked('好きです', [stale])).toBe(false);
  });
});

describe('describeRejections', () => {
  it('groups skipped entries by kind and reason, most common first', async () => {
    const { describeRejections } = await import('../src/lib/quickImportExtras');
    expect(
      describeRejections([
        { kind: 'constructions', reason: '“N” is not in the sentence.' },
        { kind: 'structure', reason: 'The chunks do not rebuild the sentence exactly (cut off?).' },
        { kind: 'structure', reason: 'The chunks do not rebuild the sentence exactly (cut off?).' },
      ]),
    ).toBe('2 × Structure: The chunks do not rebuild the sentence exactly (cut off?).; 1 × Construction: “N” is not in the sentence.');
  });
});
