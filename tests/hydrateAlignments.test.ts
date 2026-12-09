import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resetDbForTests } from '../src/db/database';
import { getDb } from '../src/db/repository';
import { alignmentCachedForSentence, hydrateAlignmentsForSentences } from '../src/db/repo/grammarPatterns';
import { createId } from '../src/lib/ids';

const REMOTE = { durationSeconds: 2, words: [{ text: '雨', start: 0, end: 0.5, phones: [] }] };
const fetchRemoteAlignments = vi.fn();
vi.mock('../src/sync/alignmentRemote', () => ({
  fetchRemoteAlignments: (ids: string[]) => fetchRemoteAlignments(ids),
}));

async function seedClip(sentenceId: string, audioId: string) {
  await getDb().sentenceAudio.put({ id: audioId, sentenceId, durationMs: 2000, blob: new Blob(['x']) } as never);
}

describe('hydrateAlignmentsForSentences', () => {
  beforeEach(() => {
    resetDbForTests(`hydrate-align-${createId('db')}`);
    fetchRemoteAlignments.mockReset();
  });

  it('copies synced alignments into the local cache so the clip counts as cached', async () => {
    await seedClip('s1', 'a1');
    expect(await alignmentCachedForSentence('s1')).toBe(false);
    fetchRemoteAlignments.mockResolvedValue(new Map([['a1', REMOTE]]));

    expect(await hydrateAlignmentsForSentences(['s1'])).toBe(1);

    expect(fetchRemoteAlignments).toHaveBeenCalledWith(['a1']);
    expect(await alignmentCachedForSentence('s1')).toBe(true);
  });

  it('only asks for clips with no local alignment, and tolerates an unreachable Supabase', async () => {
    await seedClip('s1', 'a1');
    await seedClip('s2', 'a2');
    await getDb().referenceAlignments.put({ id: 'a1', alignmentVersion: 1, computedAt: '2026-12-01T00:00:00.000Z', result: REMOTE } as never);
    fetchRemoteAlignments.mockRejectedValue(new Error('offline'));

    expect(await hydrateAlignmentsForSentences(['s1', 's2'])).toBe(0);

    expect(fetchRemoteAlignments).toHaveBeenCalledWith(['a2']);
    expect(await alignmentCachedForSentence('s2')).toBe(false);
  });
});
