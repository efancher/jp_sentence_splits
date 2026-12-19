// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getDb, resetDbForTests } from '../src/db/database';
import { hydrateReferenceAudioAfterCycle, markAudioHydrationPending, noteAudioStub } from '../src/sync/audioSync';
import { updateSyncMeta } from '../src/sync/queue';

const mocks = vi.hoisted(() => ({ client: {} as unknown, getAudioObject: vi.fn() }));
vi.mock('../src/sync/supabaseClient', () => ({ getSupabase: () => mocks.client }));
vi.mock('../src/sync/audioStorage', () => ({ putAudioObject: vi.fn(), getAudioObject: mocks.getAudioObject }));

beforeEach(async () => {
  resetDbForTests();
  vi.stubGlobal('Blob', NodeBlob);
  localStorage.clear();
  await updateSyncMeta({ syncReferenceAudio: true, wifiOnlyAudioDownload: false });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 60_000); // past the post-launch quiet period
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('end-of-cycle audio hydration', () => {
  const scanSpy = () => vi.spyOn(getDb().sentenceAudio.orderBy('id').constructor.prototype, 'primaryKeys');
  const clip = (id: string, bytes: number) => ({
    id, sentenceId: `s-${id}`, sourceId: '', sourceSentenceId: '', sourceTitle: '', mimeType: 'audio/ogg',
    durationMs: 1, startMs: 0, endMs: 1, blob: new Blob([new Uint8Array(bytes)], { type: 'audio/ogg' }), importedAt: '2026-01-01T00:00:00Z',
  });

  it('full-scans only on first run, when flagged, or weekly; noted stubs never trigger a scan', async () => {
    const scan = scanSpy();

    await hydrateReferenceAudioAfterCycle(); // never scanned: runs once
    expect(scan).toHaveBeenCalledTimes(1);

    await hydrateReferenceAudioAfterCycle(); // clean scan recorded, nothing noted: skipped
    expect(scan).toHaveBeenCalledTimes(1);

    await getDb().sentenceAudio.put(clip('filled', 3));
    noteAudioStub('filled'); // a stub that was filled meanwhile: resolved by id, no table scan
    await hydrateReferenceAudioAfterCycle();
    expect(scan).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('audioHydrate:stubIds')).toBeNull();

    markAudioHydrationPending();
    await hydrateReferenceAudioAfterCycle(); // explicit flag (e.g. too many stubs)
    expect(scan).toHaveBeenCalledTimes(2);

    await hydrateReferenceAudioAfterCycle(); // flag cleared by the clean scan
    expect(scan).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + 6 * 24 * 3_600_000);
    await hydrateReferenceAudioAfterCycle(); // still inside the week
    expect(scan).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + 2 * 24 * 3_600_000);
    await hydrateReferenceAudioAfterCycle(); // weekly safety rescan
    expect(scan).toHaveBeenCalledTimes(3);
  });

  it('falls back to a full scan when too many stubs are noted', async () => {
    const scan = scanSpy();
    await hydrateReferenceAudioAfterCycle();
    scan.mockClear();
    for (let i = 0; i <= 500; i += 1) noteAudioStub(`id${i}`);
    await hydrateReferenceAudioAfterCycle();
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it('downloads a noted stub by id, without a table scan, and keeps a failed one noted', async () => {
    // Not primaryKeys: Dexie's update() (used to store a downloaded blob) calls it too.
    const scan = vi.spyOn(getDb().sentenceAudio, 'orderBy');
    await hydrateReferenceAudioAfterCycle(); // first-run scan
    expect(scan).toHaveBeenCalledTimes(1);
    scan.mockClear();
    const stub = (id: string) => ({ ...clip(id, 0), blob: new Blob([], { type: 'audio/ogg' }) });
    await getDb().sentenceAudio.bulkPut([stub('ok'), stub('gone')]);
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'is', 'order', 'range', 'in']) chain[m] = () => chain;
    chain.then = (resolve: (v: unknown) => unknown) =>
      resolve({ data: [{ id: 'ok', storage_path: 'u/ok.opus', mime_type: 'audio/ogg' }, { id: 'gone', storage_path: 'u/gone.opus' }], error: null });
    mocks.client = { from: () => chain };
    mocks.getAudioObject.mockImplementation(async (_client: unknown, path: string) =>
      path.includes('ok') ? { blob: new Blob([new Uint8Array(4)]) } : { blob: null, error: 'offline' });
    noteAudioStub('ok');
    noteAudioStub('gone');

    await hydrateReferenceAudioAfterCycle();

    expect(scan).not.toHaveBeenCalled();
    expect((await getDb().sentenceAudio.get('ok'))?.blob.size).toBe(4);
    expect(JSON.parse(localStorage.getItem('audioHydrate:stubIds') ?? '[]')).toEqual(['gone']);
    mocks.client = {};
  });
});
