// Auto-report a slow session-planning run ("+N min" / "Replan fresh"). The planner's own timing text only exists
// once a pass finishes, so a run the learner kills leaves nothing; this files a report while it is still running
// (naming the step it is stuck in, plus what sync was doing) and another with the full timings if it ever finishes.
// Shares the slow-page report table but keeps its own daily budget, so slow-page reports cannot starve it.

import { maybeAutoReport } from './autoSlowReport';

/** Well past a normal pass (a few seconds) and short enough to arrive before the learner gives up. */
export const SLOW_PLANNING_MS = 45_000;

interface Sources {
  describeProgress: () => string;
  lastTiming: () => string;
  syncState: () => Record<string, unknown>;
}

async function file(key: string, ms: number, note: string, body: Record<string, unknown>): Promise<void> {
  const { reportSyncIssue } = await import('../db/repository');
  await maybeAutoReport(
    { path: key, ms, maxStallMs: 0, syncRunning: false, syncStage: '', initial: false, timedOut: true, at: `${new Date().toISOString()}:${key}` },
    async (autoNote) => {
      await reportSyncIssue({
        note: `${autoNote} — ${note}`,
        diagnosticsSnapshot: JSON.stringify({ kind: 'planner_timing', ...body }, null, 2),
        conflictEntity: 'page_report',
        conflictRecordId: key,
      });
    },
    { visible: typeof document === 'undefined' || document.visibilityState === 'visible', storageKey: 'autoPlannerReports:v1' },
  );
}

/** Pass `work` through unchanged, reporting it if it is still pending after `afterMs` and again when it finishes late. */
export function watchSlowPlanning<T>(
  label: string,
  work: Promise<T>,
  sources: Sources,
  afterMs: number = SLOW_PLANNING_MS,
): Promise<T> {
  if (typeof window === 'undefined') return work;
  const startedAt = performance.now();
  const sync = () => {
    try {
      return sources.syncState();
    } catch {
      return {};
    }
  };
  const timer = window.setTimeout(() => {
    void file(`planner:${label}:running`, Math.round(performance.now() - startedAt), 'still running', {
      label,
      state: 'running',
      progress: sources.describeProgress(),
      sync: sync(),
      userAgent: navigator.userAgent,
    }).catch(() => undefined);
  }, afterMs);
  const settled = () => {
    window.clearTimeout(timer);
    const ms = Math.round(performance.now() - startedAt);
    if (ms < afterMs) return;
    void file(`planner:${label}:finished`, ms, `finished after ${Math.round(ms / 1000)}s`, {
      label,
      state: 'finished',
      totalMs: ms,
      timing: sources.lastTiming(),
      sync: sync(),
      userAgent: navigator.userAgent,
    }).catch(() => undefined);
  };
  work.then(settled, settled);
  return work;
}
