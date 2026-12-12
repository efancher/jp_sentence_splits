import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const reported: Array<{ note: string; diagnosticsSnapshot: string; conflictRecordId: string }> = [];
vi.mock('../src/db/repository', () => ({
  reportSyncIssue: async (input: { note: string; diagnosticsSnapshot: string; conflictRecordId: string }) => {
    reported.push(input);
  },
}));

import { watchSlowPlanning } from '../src/lib/plannerSlowReport';

const sources = {
  describeProgress: () => 'STILL RUNNING: sentences',
  lastTiming: () => 'getSessionPlannerInput 50000 ms',
  syncState: () => ({ running: false }),
};

describe('watchSlowPlanning', () => {
  beforeEach(() => {
    reported.length = 0;
    localStorage.clear();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it('files nothing for a fast pass', async () => {
    const work = watchSlowPlanning('t-fast', Promise.resolve(1), sources, 1000);
    await expect(work).resolves.toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(reported).toHaveLength(0);
  });

  it('reports the stuck step while the pass is still running, then the final timings', async () => {
    let finish: () => void = () => {};
    const work = watchSlowPlanning('t-slow', new Promise<void>((resolve) => (finish = resolve)), sources, 1000);
    await vi.advanceTimersByTimeAsync(1500);
    expect(reported).toHaveLength(1);
    expect(JSON.parse(reported[0]!.diagnosticsSnapshot)).toMatchObject({ state: 'running', progress: 'STILL RUNNING: sentences' });
    finish();
    await work;
    await vi.advanceTimersByTimeAsync(1500);
    expect(reported).toHaveLength(2);
    expect(JSON.parse(reported[1]!.diagnosticsSnapshot)).toMatchObject({ state: 'finished', timing: 'getSessionPlannerInput 50000 ms' });
  });

  it('passes a rejection through', async () => {
    await expect(watchSlowPlanning('t-err', Promise.reject(new Error('boom')), sources, 1000)).rejects.toThrow('boom');
  });
});
