// Auto-report a slow background operation (clip loads, audio downloads) that no
// "Loading…" placeholder covers, so page-load timing never sees it. Files the same
// page report as a slow page; the snapshot carries the still-running `stepRuns`,
// which name the read that is stuck. Shares the slow-page rate limits.

import { maybeAutoReport } from './autoSlowReport';

/** Audio is expected to be quick, but a first download on a phone connection is not instant. */
export const SLOW_AUDIO_MS = 20_000;

/** Current HashRouter path (the app routes after `#`). */
function currentPath(): string {
  const hash = typeof window === 'undefined' ? '' : window.location.hash.replace(/^#/, '');
  return hash.split('?')[0] || '/';
}

/**
 * Pass `work` through unchanged; if it is still pending after `afterMs` (and the page is visible),
 * file an auto-report labelled with `label`. Never throws or delays `work`.
 */
export function watchSlowOperation<T>(label: string, work: Promise<T>, afterMs: number = SLOW_AUDIO_MS): Promise<T> {
  if (typeof window === 'undefined') return work;
  const path = currentPath();
  const startedAt = performance.now();
  const timer = window.setTimeout(() => {
    const ms = Math.round(performance.now() - startedAt);
    const key = `${path} (${label})`;
    void maybeAutoReport(
      { path: key, ms, maxStallMs: 0, syncRunning: false, syncStage: '', initial: false, timedOut: true, at: `${new Date().toISOString()}:${label}` },
      async (note) => {
        // Loaded only when a report is filed, so callers (the audio player) stay light.
        const [{ reportSyncIssue }, { buildPageSnapshot }] = await Promise.all([
          import('../db/repository'),
          import('./pageSnapshot'),
        ]);
        await reportSyncIssue({
          note,
          diagnosticsSnapshot: await buildPageSnapshot(path, '', ''),
          conflictEntity: 'page_report',
          conflictRecordId: key,
        });
      },
      { visible: document.visibilityState === 'visible' },
    ).catch(() => undefined);
  }, afterMs);
  const clear = () => window.clearTimeout(timer);
  work.then(clear, clear);
  return work;
}
