import { describe, expect, it } from 'vitest';

import type { SentenceLearningEvent } from '../src/domain/types';
import type { ProductionAttemptDetail } from '../src/lib/productionAttempt';
import {
  interleaveByFamily,
  neededMoreThanRung,
  placementFromAttempts,
  rungLadder,
  sentencesDueForWriteCheck,
  shortestNewFirst,
  weakPieces,
  writeCheckReason,
} from '../src/lib/productionPlacement';

const now = new Date(2026, 11, 10, 12, 0, 0);
const daysAgo = (n: number, hour = 9) => new Date(2026, 11, 10 - n, hour, 0, 0).toISOString();
let counter = 0;

const detail = (over: Partial<ProductionAttemptDetail> = {}): ProductionAttemptDetail => ({
  prepVersion: 1, vocabHintsOpened: 0, grammarLevelOpened: 0, referenceShown: false, tries: 1, ...over,
});
const attempt = (
  sentenceId: string, n: number, outcome: 'got_it' | 'close' | 'needed_help', production: ProductionAttemptDetail = detail(), hour = 9,
): SentenceLearningEvent => ({
  id: `p${counter++}`, visitId: 'v', bookId: 'b', sentenceId, action: 'production_attempt', timestamp: daysAgo(n, hour), outcome, production,
});
const walked = (sentenceId: string, n: number): SentenceLearningEvent => ({
  id: `w${counter++}`, visitId: 'v', bookId: 'b', sentenceId, action: 'walkthrough_completed', timestamp: daysAgo(n),
});

describe('placementFromAttempts', () => {
  it('starts at the top rung', () => {
    expect(placementFromAttempts([])).toEqual({ rung: 2, easyStreak: 0, attempts: 0 });
  });

  it('drops one rung after two consecutive easy attempts, not one', () => {
    expect(placementFromAttempts([attempt('s', 5, 'got_it')]).rung).toBe(2);
    expect(placementFromAttempts([attempt('s', 5, 'got_it'), attempt('s', 4, 'got_it')])).toMatchObject({ rung: 1, easyStreak: 0 });
  });

  it('keeps dropping to blank, and no further', () => {
    const six = [6, 5, 4, 3, 2, 1].map((n) => attempt('s', n, 'got_it'));
    expect(placementFromAttempts(six.slice(0, 4)).rung).toBe(0);
    expect(placementFromAttempts(six).rung).toBe(0);
  });

  it('variation follow-ups never move the rung or the streak', () => {
    const variation = (n: number) => attempt('s', n, 'got_it', detail({ variation: 'tense' }));
    expect(placementFromAttempts([attempt('s', 6, 'got_it'), variation(5), variation(4)])).toMatchObject({ rung: 2, easyStreak: 1, attempts: 1 });
  });

  it('a variation attempt does not count as contact for Write check timing', () => {
    const events = [walked('s', 5), attempt('s', 1, 'got_it', detail({ variation: 'tense' }))];
    expect(sentencesDueForWriteCheck(events, new Set(['s']), now)[0]).toMatchObject({ neverAttempted: true });
  });

  it('a struggle restarts the streak but never raises the rung', () => {
    const events = [attempt('s', 6, 'got_it'), attempt('s', 5, 'close'), attempt('s', 4, 'got_it')];
    expect(placementFromAttempts(events)).toMatchObject({ rung: 2, easyStreak: 1 });
    const dropped = [attempt('s', 6, 'got_it'), attempt('s', 5, 'got_it'), attempt('s', 4, 'needed_help')];
    expect(placementFromAttempts(dropped).rung).toBe(1);
  });

  it('an easy attempt that opened extra hints does not count', () => {
    const extra = detail({ grammarLevelOpened: 1 });
    // Starting at rung 1, opening grammar is more than the rung shows.
    const events = [attempt('s', 6, 'got_it', detail({ startRung: 1 })), attempt('s', 5, 'got_it', { ...extra, startRung: 1 })];
    expect(placementFromAttempts(events)).toMatchObject({ rung: 1, easyStreak: 0 });
  });

  it('opening a hint the rung already showed is free', () => {
    const shown = detail({ vocabHintsOpened: 2, grammarLevelOpened: 2 });
    expect(placementFromAttempts([attempt('s', 3, 'got_it', shown), attempt('s', 2, 'got_it', shown)]).rung).toBe(1);
  });

  it('the learner choosing a rung resets the streak and sticks', () => {
    const events = [attempt('s', 6, 'got_it'), attempt('s', 5, 'got_it', detail({ startRung: 0 }))];
    expect(placementFromAttempts(events)).toMatchObject({ rung: 0, easyStreak: 1 });
  });
});

describe('neededMoreThanRung and rungLadder', () => {
  it('compares what was opened with what the rung showed', () => {
    expect(neededMoreThanRung(detail({ vocabHintsOpened: 1 }), 0)).toBe(true);
    expect(neededMoreThanRung(detail({ vocabHintsOpened: 1 }), 1)).toBe(false);
    expect(neededMoreThanRung(detail({ grammarLevelOpened: 2 }), 1)).toBe(true);
    expect(neededMoreThanRung(detail({ referenceShown: true }), 2)).toBe(true);
  });

  it('opens within what the sentence can show', () => {
    expect(rungLadder(2, { vocabTotal: 3, grammarMax: 2 })).toEqual({ vocabRevealed: 3, grammarLevel: 2, referenceShown: false });
    expect(rungLadder(1, { vocabTotal: 3, grammarMax: 2 })).toEqual({ vocabRevealed: 3, grammarLevel: 0, referenceShown: false });
    expect(rungLadder(0, { vocabTotal: 3, grammarMax: 2 })).toEqual({ vocabRevealed: 0, grammarLevel: 0, referenceShown: false });
    expect(rungLadder(2, { vocabTotal: 0, grammarMax: 0 })).toEqual({ vocabRevealed: 0, grammarLevel: 0, referenceShown: false });
  });
});

describe('interleaveByFamily', () => {
  const item = (id: string, family?: string, neededHelpLast = false) => ({ id, family, neededHelpLast });
  const order = (list: { id: string }[]) => list.map((i) => i.id).join(',');

  it('alternates families while keeping urgency order within a family', () => {
    const items = [item('a1', 'A'), item('a2', 'A'), item('b1', 'B'), item('c1', 'C')];
    expect(order(interleaveByFamily(items))).toBe('a1,b1,c1,a2');
  });

  it('avoids the family written most recently', () => {
    const items = [item('a1', 'A'), item('b1', 'B')];
    expect(order(interleaveByFamily(items, 'A'))).toBe('b1,a1');
  });

  it('keeps needed-help items in front and never drops anything', () => {
    const items = [item('a1', 'A'), item('h', 'A', true), item('a2', 'A')];
    const out = interleaveByFamily(items);
    expect(order(out)).toBe('h,a1,a2');
    expect(out).toHaveLength(3);
  });

  it('items without a family never block', () => {
    const items = [item('x'), item('y'), item('a1', 'A')];
    expect(order(interleaveByFamily(items, 'A'))).toBe('x,y,a1');
  });
});

describe('sentencesDueForWriteCheck', () => {
  const ids = (...list: string[]) => new Set(list);

  it('waits a day after the walkthrough, then asks', () => {
    expect(sentencesDueForWriteCheck([walked('s', 0)], ids('s'), now)).toEqual([]);
    expect(sentencesDueForWriteCheck([walked('s', 1)], ids('s'), now)[0]).toMatchObject({ sentenceId: 's', neverAttempted: true, rung: 2 });
  });

  it('ignores sentences without a walkthrough or outside the candidate set', () => {
    expect(sentencesDueForWriteCheck([attempt('s', 5, 'got_it')], ids('s'), now)).toEqual([]);
    expect(sentencesDueForWriteCheck([walked('s', 5)], ids('other'), now)).toEqual([]);
  });

  it('stretches the gap with each good day and resets on needed help', () => {
    const base = [walked('s', 30), attempt('s', 12, 'got_it'), attempt('s', 8, 'close')];
    // Two good days → 4-day gap; last contact 8d ago → 4d overdue.
    expect(sentencesDueForWriteCheck(base, ids('s'), now)[0]).toMatchObject({ overdueDays: 4, neededHelpLast: false });
    expect(sentencesDueForWriteCheck([...base, attempt('s', 3, 'got_it')], ids('s'), now)).toEqual([]);
    const reset = [...base, attempt('s', 2, 'needed_help')];
    expect(sentencesDueForWriteCheck(reset, ids('s'), now)[0]).toMatchObject({ neededHelpLast: true, daysSinceContact: 2 });
  });

  it('counts same-day repeats once', () => {
    const events = [walked('s', 30), attempt('s', 12, 'got_it', detail(), 9), attempt('s', 12, 'got_it', detail(), 15)];
    // One good day → 2-day gap; 12 days since contact → 10 overdue.
    expect(sentencesDueForWriteCheck(events, ids('s'), now)[0]).toMatchObject({ overdueDays: 10 });
  });

  it('orders needed-help first, then most overdue', () => {
    const events = [
      walked('a', 20), walked('b', 3), walked('c', 9), attempt('c', 2, 'needed_help'),
    ];
    expect(sentencesDueForWriteCheck(events, ids('a', 'b', 'c'), now).map((d) => d.sentenceId)).toEqual(['c', 'a', 'b']);
  });

  it('reports the rung from the attempt history', () => {
    const events = [walked('s', 30), attempt('s', 20, 'got_it'), attempt('s', 19, 'got_it')];
    expect(sentencesDueForWriteCheck(events, ids('s'), now)[0]).toMatchObject({ rung: 1 });
  });

  it('explains why a sentence is due', () => {
    const [fresh] = sentencesDueForWriteCheck([walked('s', 2)], ids('s'), now);
    expect(writeCheckReason(fresh!)).toMatch(/Walked through 2d ago/);
    const [helped] = sentencesDueForWriteCheck([walked('s', 9), attempt('s', 3, 'needed_help')], ids('s'), now);
    expect(writeCheckReason(helped!)).toMatch(/needed help/i);
  });

  it('backs off when only the pieces were revisited since a whole attempt, and drops front priority', () => {
    const pieces = (n: number) => attempt('s', n, 'close', detail({ stage: 'pieces', pieceMarks: [{ text: 'A', known: false }] }));
    const helped = attempt('s', 9, 'needed_help');
    // One piece session: still the 1-day gap, but no longer pinned to the front.
    expect(sentencesDueForWriteCheck([walked('s', 12), helped, pieces(1)], ids('s'), now)[0]).toMatchObject({ neededHelpLast: false });
    // Three piece days (the latest yesterday): wait 4 days, so not due.
    expect(sentencesDueForWriteCheck([walked('s', 12), helped, pieces(3), pieces(2), pieces(1)], ids('s'), now)).toEqual([]);
    // Two piece days, latest 2 days ago: gap is 2, so due again.
    expect(sentencesDueForWriteCheck([walked('s', 12), helped, pieces(3), pieces(2)], ids('s'), now)).toHaveLength(1);
  });
});

describe('placementFromAttempts scaffold rungs', () => {
  it('starts at the top rung the sentence offers', () => {
    expect(placementFromAttempts([], 4)).toMatchObject({ rung: 4, attempts: 0 });
  });

  it('steps down only after two easy attempts on a scaffold rung', () => {
    const one = [attempt('s', 5, 'got_it', detail({ startRung: 4 }))];
    expect(placementFromAttempts(one, 4).rung).toBe(4);
    const two = [...one, attempt('s', 4, 'got_it', detail({ startRung: 4 }))];
    expect(placementFromAttempts(two, 4).rung).toBe(3);
  });

  it('ignores piece-drill events when placing', () => {
    const marks = { stage: 'pieces' as const, pieceMarks: [{ text: 'a', known: true }] };
    const events = [attempt('s', 5, 'got_it', detail({ startRung: 4 })), attempt('s', 4, 'got_it', detail(marks)), attempt('s', 3, 'got_it', detail(marks))];
    expect(placementFromAttempts(events, 4).rung).toBe(4);
  });

  it('does not count an easy attempt that needed the gap answers shown', () => {
    const events = [attempt('s', 5, 'got_it', detail({ startRung: 4, scaffoldShown: 1 }))];
    expect(placementFromAttempts(events, 4).rung).toBe(4);
  });

  it('treats legacy events without a start rung as written at rung 2 or lower, so they never send the learner back up', () => {
    const events = [attempt('s', 5, 'got_it')];
    expect(placementFromAttempts(events, 4)).toMatchObject({ rung: 2, easyStreak: 1 });
  });
});

describe('weakPieces', () => {
  const pieces = [{ text: 'A', cue: 'a' }, { text: 'B', cue: 'b' }];
  const drill = (n: number, marks: [boolean, boolean]) =>
    attempt('s', n, 'close', detail({ stage: 'pieces', pieceMarks: [{ text: 'A', known: marks[0] }, { text: 'B', known: marks[1] }] }));

  it('treats every piece as weak before any drill', () => {
    expect(weakPieces([], pieces)).toEqual(pieces);
  });

  it('needs two Got its in a row; one is not enough', () => {
    expect(weakPieces([drill(3, [true, false])], pieces).map((p) => p.text)).toEqual(['A', 'B']);
    expect(weakPieces([drill(3, [true, false]), drill(2, [true, true])], pieces).map((p) => p.text)).toEqual(['B']);
  });

  it('resets a piece on Not yet', () => {
    expect(weakPieces([drill(4, [true, true]), drill(3, [false, true]), drill(2, [true, true])], pieces).map((p) => p.text)).toEqual(['A']);
  });

  it('is empty once every piece has two in a row', () => {
    expect(weakPieces([drill(3, [true, true]), drill(2, [true, true])], pieces)).toEqual([]);
  });
});

describe('shortestNewFirst', () => {
  const entry = (sentenceId: string, neverAttempted: boolean) => ({ sentenceId, neverAttempted });

  it('refills the new-sentence slots shortest first and leaves repeats where they were', () => {
    const due = [entry('long', true), entry('repeat', false), entry('short', true), entry('mid', true)];
    const lengths = new Map([['long', 30], ['short', 8], ['mid', 15], ['repeat', 40]]);
    expect(shortestNewFirst(due, lengths).map((e) => e.sentenceId)).toEqual(['short', 'repeat', 'mid', 'long']);
  });

  it('puts sentences of unknown length last among the new ones', () => {
    const due = [entry('a', true), entry('b', true)];
    expect(shortestNewFirst(due, new Map([['b', 9]])).map((e) => e.sentenceId)).toEqual(['b', 'a']);
  });
});
