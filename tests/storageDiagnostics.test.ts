import { beforeEach, describe, expect, it } from 'vitest';

import { getDb, resetDbForTests } from '../src/db/database';
import { createId } from '../src/lib/ids';
import {
  getStorageSnapshot,
  probeTableReads,
  refreshStorageSnapshot,
  resetStorageDiagnosticsForTests,
} from '../src/lib/storageDiagnostics';
import type { VocabularyItem } from '../src/domain/types';

beforeEach(() => {
  resetDbForTests(`storage-diag-${createId('db')}`);
  resetStorageDiagnosticsForTests();
});

describe('storage diagnostics', () => {
  it('publishes the snapshot as soon as it starts and finishes as done with per-table count timings', async () => {
    const pending = refreshStorageSnapshot();
    // A report taken while the probes are still queued sees a running snapshot, not nothing.
    expect(getStorageSnapshot()?.state).toBe('running');
    await pending;
    const snapshot = getStorageSnapshot()!;
    expect(snapshot.state).toBe('done');
    expect(snapshot.tableCounts.studyItems).toBe(0);
    expect(snapshot.countMs.studyItems).toBeGreaterThanOrEqual(0);
  });

  it('times a whole-table read of each strength-scan table once per session, and keeps it across refreshes', async () => {
    await getDb().vocabularyItems.put({ id: createId('vocab'), expression: '雪', reading: 'ゆき', meaning: 'snow' } as VocabularyItem);
    await probeTableReads();
    const probe = getStorageSnapshot()!.tableReadMs!;
    expect(Object.keys(probe).sort()).toEqual(
      ['reviews', 'sentenceLearningEvents', 'sentenceVocabulary', 'studyItems', 'vocabularyItems'].sort(),
    );
    expect(probe.vocabularyItems).toMatchObject({ rows: 1, syncRunning: false });

    await getDb().vocabularyItems.put({ id: createId('vocab'), expression: '冬', reading: 'ふゆ', meaning: 'winter' } as VocabularyItem);
    await probeTableReads(); // already ran this session
    expect(getStorageSnapshot()!.tableReadMs!.vocabularyItems!.rows).toBe(1);

    await refreshStorageSnapshot();
    expect(getStorageSnapshot()!.tableReadMs!.vocabularyItems!.rows).toBe(1);
  });
});
