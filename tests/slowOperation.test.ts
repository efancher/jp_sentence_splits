// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const reportSyncIssue = vi.fn().mockResolvedValue(undefined);
vi.mock('../src/db/repository', () => ({ reportSyncIssue: (...args: unknown[]) => reportSyncIssue(...args) }));
vi.mock('../src/lib/pageSnapshot', () => ({ buildPageSnapshot: async () => '{}' }));

import { resetAutoReportState } from '../src/lib/autoSlowReport';
import { watchSlowOperation } from '../src/lib/slowOperation';

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  resetAutoReportState();
  reportSyncIssue.mockClear();
  window.location.hash = '#/read/b1';
});
afterEach(() => vi.useRealTimers());

describe('watchSlowOperation', () => {
  it('files a report when the work is still pending after the threshold', async () => {
    const work = new Promise<void>(() => undefined);
    void watchSlowOperation('audio download', work, 20_000);
    await vi.advanceTimersByTimeAsync(20_001);
    expect(reportSyncIssue).toHaveBeenCalledTimes(1);
    expect(reportSyncIssue.mock.calls[0]![0].note).toContain('(audio download)');
  });

  it('stays quiet when the work finishes in time, and returns its value', async () => {
    let resolve!: (value: number) => void;
    const result = watchSlowOperation('clip audio load', new Promise<number>((r) => { resolve = r; }), 20_000);
    await vi.advanceTimersByTimeAsync(5_000);
    resolve(7);
    expect(await result).toBe(7);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reportSyncIssue).not.toHaveBeenCalled();
  });
});
