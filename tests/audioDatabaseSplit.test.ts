// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';

import { migrateLegacySentenceAudio } from '../src/db/audioDatabase';
import { getDb, resetDbForTests } from '../src/db/database';
import { createId } from '../src/lib/ids';
import type { SentenceAudio } from '../src/domain/types';

function clip(id: string, sentenceId: string): SentenceAudio {
  return {
    id,
    sentenceId,
    sourceId: 'src',
    sourceSentenceId: id,
    sourceTitle: 'Source',
    mimeType: 'audio/mp4',
    durationMs: 1000,
    startMs: 0,
    endMs: 1000,
    blob: new Blob(['x'], { type: 'audio/mp4' }),
    importedAt: '2026-01-01T00:00:00.000Z',
  } as SentenceAudio;
}

beforeEach(() => {
  resetDbForTests(`audio-split-${createId('db')}`);
});

describe('sentence audio database', () => {
  it('stores clips in a separate database from the main one', async () => {
    const db = getDb();
    await db.sentenceAudio.put(clip('a1', 's1'));
    expect(await db.audio.sentenceAudio.get('a1')).toBeTruthy();
    expect(db.audio.name).toBe(`${db.name}-audio`);
    expect(await db.table('sentenceAudio').count()).toBe(0); // legacy store untouched
    expect(await db.sentenceAudio.where('sentenceId').equals('s1').count()).toBe(1);
  });

  it('moves clips left in the legacy store, in chunks, and is a no-op afterwards', async () => {
    const db = getDb();
    const rows = Array.from({ length: 130 }, (_, i) => clip(`a${i}`, `s${i % 7}`));
    await db.table('sentenceAudio').bulkPut(rows);
    await db.sentenceAudio.put(clip('already', 'sX'));
    const progress: number[] = [];
    const moved = await migrateLegacySentenceAudio(db, (remaining) => progress.push(remaining));
    expect(moved).toBe(130);
    expect(progress[0]).toBe(130);
    expect(progress.at(-1)).toBe(0);
    expect(await db.table('sentenceAudio').count()).toBe(0);
    expect(await db.sentenceAudio.count()).toBe(131);
    expect(await migrateLegacySentenceAudio(db)).toBe(0);
  });
});
