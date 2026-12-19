// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getDb, resetDbForTests } from '../src/db/database';
import { hydrateReferenceAudioAfterCycle, markAudioHydrationPending } from '../src/sync/audioSync';
import { updateSyncMeta } from '../src/sync/queue';

vi.mock('../src/sync/supabaseClient', () => ({ getSupabase: () => ({}) }));

beforeEach(async () => {
  resetDbForTests();
  localStorage.clear();
  await updateSyncMeta({ syncReferenceAudio: true });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 60_000); // past the post-launch quiet period
});

afterEach(() => {
  vi.useRealTimers();
});

describe('end-of-cycle audio hydration', () => {
  it('scans the blob table only when a pull stored new clip rows or a day has passed', async () => {
    const scan = vi.spyOn(getDb().sentenceAudio.orderBy('id').constructor.prototype, 'primaryKeys');

    await hydrateReferenceAudioAfterCycle(); // never scanned: runs once
    expect(scan).toHaveBeenCalledTimes(1);

    await hydrateReferenceAudioAfterCycle(); // clean scan recorded: skipped
    expect(scan).toHaveBeenCalledTimes(1);

    markAudioHydrationPending();
    await hydrateReferenceAudioAfterCycle(); // new metadata-only rows arrived
    expect(scan).toHaveBeenCalledTimes(2);

    await hydrateReferenceAudioAfterCycle(); // pending cleared by the clean scan
    expect(scan).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + 25 * 3_600_000);
    await hydrateReferenceAudioAfterCycle(); // daily safety rescan
    expect(scan).toHaveBeenCalledTimes(3);
  });
});
