import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  beginSyncCycle,
  endSyncCycle,
  getSyncProgress,
  notePullPage,
  notePushed,
  resetSyncProgressForTests,
  setPushPlan,
  setSyncStage,
  holdSyncForForegroundRead,
  whenForegroundReadsDone,
  whenSyncIdle,
} from './progress';

beforeEach(() => resetSyncProgressForTests());

describe('sync progress', () => {
  it('tracks stages, counters and a last-cycle summary', () => {
    beginSyncCycle(1000);
    setSyncStage('push', 1000);
    setPushPlan(3);
    notePushed(2, 'study_items');
    notePushed(1, 'reviews');
    setSyncStage('pull', 1500);
    notePullPage(100, 4);
    notePullPage(20, 0);
    expect(getSyncProgress()).toMatchObject({ running: true, stage: 'pull', pushDone: 3, pullEvents: 120, pullPages: 2, pullSkipped: 4 });
    endSyncCycle(true, 4000);
    const progress = getSyncProgress();
    expect(progress.running).toBe(false);
    expect(progress.lastCycle).toMatchObject({ ok: true, totalMs: 3000, pushed: 3, pulledEvents: 120 });
    expect(progress.lastCycle?.stageMs).toMatchObject({ push: 500, pull: 2500 });
  });

  it('a new cycle resets counters but keeps the previous summary', () => {
    beginSyncCycle(0);
    endSyncCycle(false, 10);
    beginSyncCycle(20);
    expect(getSyncProgress().pushDone).toBe(0);
    expect(getSyncProgress().lastCycle?.ok).toBe(false);
  });
});

describe('whenSyncIdle', () => {
  afterEach(() => vi.useRealTimers());

  it('resolves at once when no cycle runs', async () => {
    await expect(whenSyncIdle(1000)).resolves.toBeUndefined();
  });

  it('waits for the running cycle to end', async () => {
    beginSyncCycle(0);
    let settled = false;
    const wait = whenSyncIdle(60_000).then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    endSyncCycle(true, 10);
    await wait;
    expect(settled).toBe(true);
  });

  it('gives up after the cap while sync keeps running', async () => {
    vi.useFakeTimers();
    beginSyncCycle(0);
    const wait = whenSyncIdle(5000);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(wait).resolves.toBeUndefined();
  });
});

describe('whenForegroundReadsDone', () => {
  afterEach(() => vi.useRealTimers());

  it('resolves at once with no hold', async () => {
    await expect(whenForegroundReadsDone(1000)).resolves.toBeUndefined();
  });

  it('waits for every hold to release, and release is idempotent', async () => {
    const a = holdSyncForForegroundRead();
    const b = holdSyncForForegroundRead();
    let settled = false;
    void whenForegroundReadsDone(60_000).then(() => { settled = true; });
    a();
    a();
    await Promise.resolve();
    expect(settled).toBe(false);
    b();
    await Promise.resolve();
    expect(settled).toBe(true);
  });

  it('gives up after the cap so sync is delayed, not starved', async () => {
    vi.useFakeTimers();
    const release = holdSyncForForegroundRead();
    let settled = false;
    void whenForegroundReadsDone(5000).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(5000);
    expect(settled).toBe(true);
    release();
  });
});
