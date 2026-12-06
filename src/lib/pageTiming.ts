// Page load timing: how long each screen shows a "Loading…" placeholder after
// navigation, plus the longest main-thread stall in that window, so "this page
// took 25 seconds" can be told apart as slow IndexedDB (no stall) vs slow JS
// (big stall) vs sync contention (sync stage recorded). No per-page wiring.

export interface PageTiming {
  /** Pathname (no query/hash). */
  path: string;
  /** Navigation (or app launch, when `initial`) until no loading placeholder remained. */
  ms: number;
  /** Longest gap beyond the poll interval — JS hogging the thread. */
  maxStallMs: number;
  syncRunning: boolean;
  syncStage: string;
  initial: boolean;
  /** Gave up waiting; the page was still showing a placeholder. */
  timedOut: boolean;
  /** Round trip of one trivial IndexedDB read issued as navigation began; high = the queue was already backed up. */
  idbProbeMs?: number;
  at: string;
}

export const SLOW_PAGE_MS = 5_000;
const GIVE_UP_MS = 60_000;
const POLL_MS = 100;
const MAX_KEPT = 30;
const STORAGE_KEY = 'pageTimings:v1';

const LOADING_TEXT = /^loading\b/i;

/** True while `root` still shows a leaf element reading "Loading…" (any suffix). */
export function hasLoadingPlaceholder(root: ParentNode): boolean {
  if (root.querySelector('.route-loading')) return true;
  for (const el of root.querySelectorAll('p, div, span, li')) {
    if (el.children.length > 0) continue;
    const text = el.textContent?.trim() ?? '';
    // Content inside a collapsed <details> is hidden and often loads only once opened
    // (book page "Generate extras"), so its placeholder is not the page still loading.
    if (text.length <= 60 && LOADING_TEXT.test(text) && !el.closest('details:not([open])')) return true;
  }
  return false;
}

function loadStored(): PageTiming[] {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as PageTiming[]).slice(-MAX_KEPT) : [];
  } catch {
    return [];
  }
}

let timings: PageTiming[] = loadStored();
const listeners = new Set<() => void>();

function record(timing: PageTiming): void {
  timings = [...timings, timing].slice(-MAX_KEPT);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(timings));
  } catch {
    // Quota/private mode: in-memory history is enough.
  }
  for (const listener of listeners) listener();
}

export function getPageTimings(): PageTiming[] {
  return timings;
}

export function subscribePageTimings(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Start timing a navigation. Returns a cancel function (call when the route
 * changes again or the shell unmounts). `startedAt` is a `performance.now()`
 * value; pass 0 for the initial load to include app boot.
 */
export function trackPageLoad(options: {
  path: string;
  root: ParentNode | null;
  initial: boolean;
  startedAt: number;
  syncState: () => { running: boolean; stage: string };
  /** Resolves with the round trip (ms) of a trivial IndexedDB read. */
  probeIdb?: () => Promise<number>;
}): () => void {
  const { path, root, initial, startedAt, syncState, probeIdb } = options;
  if (!root) return () => undefined;
  let last = performance.now();
  let maxStall = 0;
  let clearStreak = 0;
  // A backgrounded page is suspended (iOS), so the gap after returning is not a stall.
  let wasHidden = false;
  const onVisibility = () => { wasHidden = true; };
  document.addEventListener('visibilitychange', onVisibility);
  // Sync state as the page started loading is what matters, not after it settled.
  const startSync = syncState();
  let idbProbeMs: number | undefined;
  probeIdb?.().then((ms) => { idbProbeMs = ms; }, () => undefined);
  const finish = (timedOut: boolean) => {
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisibility);
    record({
      path,
      ms: Math.round(performance.now() - startedAt),
      maxStallMs: Math.round(maxStall),
      syncRunning: startSync.running,
      syncStage: startSync.stage,
      initial,
      timedOut,
      idbProbeMs,
      at: new Date().toISOString(),
    });
  };
  const timer = window.setInterval(() => {
    const now = performance.now();
    if (!wasHidden && !document.hidden) maxStall = Math.max(maxStall, now - last - POLL_MS);
    wasHidden = false;
    last = now;
    // Two clear polls in a row: lazy routes swap the Suspense fallback for the
    // page, which then shows its own placeholder a tick later.
    clearStreak = hasLoadingPlaceholder(root) ? 0 : clearStreak + 1;
    if (clearStreak >= 2) finish(false);
    else if (now - startedAt > GIVE_UP_MS) finish(true);
  }, POLL_MS);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}

/** Compact summary for report snapshots. */
export function summarizePageTimings(): PageTiming[] {
  return timings.slice(-10);
}

// --- Step timing inside slow loaders -----------------------------------------
// A page-level number says a page was slow; marks inside its data query say
// which await was. Runs still in flight are reported too, so a load that hangs
// shows where it is stuck.

export interface StepRun {
  name: string;
  totalMs: number;
  steps: Record<string, number>;
  /** Sizes of what the run read (rows, ids), so a slow step can be set against how much it handled. */
  counts: Record<string, number>;
  at: string;
}

const STEP_RUN_MIN_MS = 300;
const MAX_STEP_RUNS = 15;
const finishedRuns: StepRun[] = [];
const inFlight = new Set<{ name: string; startedAt: number; steps: Record<string, number>; counts: Record<string, number>; last: number }>();

export interface StepTimer {
  /** Time since the previous mark; for steps that run one after another. */
  mark: (label: string) => void;
  /** Time one promise takes by itself; for steps that run concurrently, where `mark` would blur them together. */
  track: <T>(label: string, work: Promise<T>) => Promise<T>;
  /** Record how much a step handled (rows, ids). */
  count: (label: string, value: number) => void;
  done: () => void;
}

export function stepTimer(name: string): StepTimer {
  const startedAt = performance.now();
  const run = { name, startedAt, steps: {} as Record<string, number>, counts: {} as Record<string, number>, last: startedAt };
  inFlight.add(run);
  return {
    mark(label) {
      const now = performance.now();
      run.steps[label] = (run.steps[label] ?? 0) + Math.round(now - run.last);
      run.last = now;
    },
    track(label, work) {
      const began = performance.now();
      const record = () => { run.steps[label] = (run.steps[label] ?? 0) + Math.round(performance.now() - began); };
      return work.then(
        (value) => { record(); return value; },
        (error) => { record(); throw error; },
      );
    },
    count(label, value) {
      run.counts[label] = value;
    },
    done() {
      inFlight.delete(run);
      const totalMs = Math.round(performance.now() - startedAt);
      if (totalMs < STEP_RUN_MIN_MS) return;
      finishedRuns.push({ name, totalMs, steps: run.steps, counts: run.counts, at: new Date().toISOString() });
      if (finishedRuns.length > MAX_STEP_RUNS) finishedRuns.shift();
    },
  };
}

export function summarizeStepRuns(): { finished: StepRun[]; inFlight: unknown[] } {
  const now = performance.now();
  return {
    finished: [...finishedRuns],
    inFlight: [...inFlight]
      .filter((run) => now - run.startedAt >= STEP_RUN_MIN_MS)
      .map((run) => ({ name: run.name, runningMs: Math.round(now - run.startedAt), stepsSoFar: run.steps, counts: run.counts })),
  };
}
