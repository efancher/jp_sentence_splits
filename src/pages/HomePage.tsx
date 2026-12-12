import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { DailyPracticePanel } from '../components/DailyPracticePanel';
import { readSettings } from '../db/database';
import { getSyncProgress, subscribeSyncProgress } from '../sync/progress';
import { watchSlowPlanning } from '../lib/plannerSlowReport';
import {
  addMinutesToTodaySession,
  computeLearningBalance,
  deleteTodayPlannerSession,
  replanTodayPlannerSession,
  explainWeakWordRevisits,
  describePlannerProgress,
  getLastPlannerTiming,
  warmPlannerReads,
  getEarlierOpenPlannerSession,
  getTodayPlannerSession,
  updateSettings,
} from '../db/repository';
import type { PlannerStepStatus, SessionBucket } from '../domain/types';
import type { WeakWordExplanation } from '../lib/weakWordExplain';
import { ALL_SESSION_BUCKETS } from '../lib/sessionPlanner';
import { SESSION_STEP_CATEGORY_LABELS, sessionStepCategory } from '../lib/sessionStepCategory';
import {
  BASELINE_SESSION_ALLOCATION,
  DEFAULT_DAILY_BUDGET_MINUTES,
  TOP_UP_INCREMENTS_MINUTES,
} from '../lib/sessionPlannerConfig';

/**
 * The Learning Orchestrator's home screen (docs/AI_OVERVIEW.md) — the "what
 * should I do?" landing experience, replacing Books as the index route. One
 * growing **daily** list (`PlannerSession`, keyed one-per-local-day) rather
 * than a fixed-length Quick/Normal/Deep sitting, since real usage is a
 * roughly hour-a-day budget picked up in small pieces throughout the day —
 * "Start"/"+more time" are both just `addMinutesToTodaySession`, so the
 * first tap of the day creates the session and every later tap tops it up.
 * A compact rolling-window balance view sits below it, and direct links to
 * every area stay one tap away, so the recommendation guides without
 * gating (design brief §11's "don't clutter" instruction, unchanged from
 * the original version of this page).
 *
 * The activity split (2026-08-26 follow-up) is set directly here, in a
 * hideable section right before Start/+time, instead of on Settings — user
 * feedback found the earlier Explore/Understand/Practice/Retain abstraction
 * not concrete enough to set percentages against, so it's now framed as
 * four named activities (glossing/grammar/shadowing/review) and this is the
 * only place it's editable.
 */

const SESSION_BUCKET_LABELS: Record<SessionBucket, string> = {
  glossing: 'New sentences, fresh tries & vocabulary',
  grammar: 'Grammar',
  shadowing: 'Shadowing',
  review: 'Review',
};

const STEP_STATUS_LABELS: Record<PlannerStepStatus, string> = {
  pending: 'Up next',
  active: 'In progress',
  completed: 'Done',
  skipped: 'Skipped',
  replaced: 'Replaced',
};

const SHORTCUTS = [
  { to: '/books', label: 'Books' },
  { to: '/grammar', label: 'Grammar' },
  { to: '/review', label: 'Review' },
  { to: '/vocabulary', label: 'Words' },
  { to: '/pronunciation', label: 'Pronunciation' },
  { to: '/pitch-accent', label: 'Pitch-accent drill' },
  { to: '/pitch-ear-trainer', label: 'Pitch ear trainer' },
  { to: '/relative-pitch-trainer', label: 'Relative pitch trainer' },
  { to: '/progress', label: 'Progress' },
  { to: '/search', label: 'Library / Search' },
] as const;

function formatDaysSince(days: number | null): string {
  if (days === null) return 'not yet';
  if (days < 1) return 'today';
  const rounded = Math.round(days);
  return `${rounded}d ago`;
}

/** Why walked-through sentences are (or are not) being brought back for weak words, loaded only when opened. */
function WeakWordRevisitExplainer() {
  const [rows, setRows] = useState<WeakWordExplanation[] | 'loading' | undefined>();
  return (
    <details
      className="panel"
      onToggle={(event) => {
        if (!event.currentTarget.open || rows !== undefined) return;
        setRows('loading');
        void explainWeakWordRevisits().then(setRows, () => setRows([]));
      }}
    >
      <summary>Why no Fresh try for weak words?</summary>
      {rows === undefined ? null : rows === 'loading' ? (
        <p className="muted">Checking…</p>
      ) : rows.length === 0 ? (
        <p className="muted">No sentence has a completed walkthrough yet, so nothing can be brought back.</p>
      ) : (
        <ul className="stack" style={{ gap: '0.4rem', paddingLeft: '1.1rem', margin: '0.4rem 0 0' }}>
          {rows.map((row) => (
            <li key={row.sentenceId}>
              <span className="jp">{row.preview}</span>{' '}
              <strong>{row.verdict === 'eligible' ? 'can be revisited' : row.verdict === 'too_soon' ? 'too soon' : 'nothing weak'}</strong>
              <div className="muted" style={{ fontSize: '0.85rem' }}>{row.detail}</div>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

/** What a slow-planning report carries besides the planner's own steps: whether sync was competing for IndexedDB. */
const plannerReportSources = {
  describeProgress: describePlannerProgress,
  lastTiming: getLastPlannerTiming,
  syncState: () => {
    const { running, stage, pushTotal, pushDone, pullPages, pullEvents, lastCycle } = getSyncProgress();
    return { running, stage, pushTotal, pushDone, pullPages, pullEvents, lastCycleMs: lastCycle?.totalMs ?? null };
  },
};

export function HomePage() {
  const navigate = useNavigate();
  const [addingMinutes, setAddingMinutes] = useState<number | null>(null);
  // Read the tables the planner scans in the background, so the first "add time" tap finds them ready.
  useEffect(() => {
    const signal = { cancelled: false };
    const timer = window.setTimeout(() => void warmPlannerReads(signal), 1500);
    return () => {
      signal.cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);
  // Temporary diagnostic: per-step planner timings, shown on-screen because a phone has no console.
  const [plannerTiming, setPlannerTiming] = useState('');
  const syncProgress = useSyncExternalStore(subscribeSyncProgress, () => getSyncProgress());
  // Planning reads whole tables from IndexedDB, which queues behind a large sync push on a phone.
  const syncBacklog = syncProgress.running && syncProgress.stage === 'push' ? syncProgress.pushTotal - syncProgress.pushDone : 0;
  const addingLabel = syncBacklog > 100 ? `Adding… (sync busy: ${syncBacklog} left)` : 'Adding…';
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [replanning, setReplanning] = useState(false);
  // Open by default (2026-08-27 follow-up) — hiding it behind a click meant
  // the split was easy to forget to adjust before starting/topping up.
  const [splitOpen, setSplitOpen] = useState(true);
  // null = follow the saved default (settings.sessionAllocation); set once the
  // learner edits a value here, and persisted back as the new default on add.
  const [customSplit, setCustomSplit] = useState<Record<SessionBucket, number> | null>(null);
  // Raw text for fields currently being edited, so a half-typed or momentarily
  // empty value ("" while backspacing a single digit) isn't snapped back by the
  // controlled input before the learner can retype it. Cleared on blur.
  const [splitDrafts, setSplitDrafts] = useState<Partial<Record<SessionBucket, string>>>({});

  // Sentinel `null` for "loaded, no session today" — useLiveQuery itself
  // returns undefined while loading, so leaving getTodayPlannerSession's own
  // undefined-when-absent result unwrapped would make "just cleared" and
  // "still fetching" indistinguishable (same convention StudyItemDebugPage
  // uses).
  const session = useLiveQuery(async () => (await getTodayPlannerSession()) ?? null, []);
  const earlierSession = useLiveQuery(() => getEarlierOpenPlannerSession(), []);
  const balance = useLiveQuery(() => computeLearningBalance(), []);
  const settings = useLiveQuery(() => readSettings(), []);
  const dailyBudgetMinutes = settings?.dailyBudgetMinutes ?? DEFAULT_DAILY_BUDGET_MINUTES;
  const activeSplit = customSplit ?? settings?.sessionAllocation ?? BASELINE_SESSION_ALLOCATION;

  async function handleAdd(minutes: number) {
    setAddingMinutes(minutes);
    const tapped = performance.now();
    try {
      const now = new Date();
      await watchSlowPlanning(`add-${minutes}`, addMinutesToTodaySession(minutes, now, customSplit ?? undefined), plannerReportSources);
      if (customSplit) await updateSettings({ sessionAllocation: customSplit });
      setPlannerTiming(`Tap to done ${Math.round(performance.now() - tapped)} ms\n${getLastPlannerTiming()}`);
    } finally {
      setAddingMinutes(null);
    }
  }

  async function handleReplan() {
    setReplanning(true);
    const tapped = performance.now();
    try {
      await watchSlowPlanning(
        'replan',
        replanTodayPlannerSession(dailyBudgetMinutes, new Date(), customSplit ?? undefined),
        plannerReportSources,
      );
      if (customSplit) await updateSettings({ sessionAllocation: customSplit });
      setPlannerTiming(`Replan ${Math.round(performance.now() - tapped)} ms (no cached reads)\n${getLastPlannerTiming()}`);
    } finally {
      setReplanning(false);
      setConfirmingClear(false);
    }
  }

  async function handleClear() {
    await deleteTodayPlannerSession(new Date());
    setConfirmingClear(false);
  }

  const hasUnsettledStep = session?.steps.some(
    (step) => step.status === 'pending' || step.status === 'active',
  );

  const planControls = confirmingClear ? (
    <div className="row" style={{ gap: '0.5rem', alignItems: 'center' }}>
      <span className="muted" style={{ fontSize: '0.85rem' }}>
        Clear today's plan and start over? Completed work (reviews, analysis, vocab
        confirmations) isn't affected.
      </span>
      <button type="button" className="danger" onClick={handleClear}>
        Yes, clear it
      </button>
      <button type="button" className="ghost" onClick={() => setConfirmingClear(false)}>
        Cancel
      </button>
    </div>
  ) : (
    <>
      <div className="row" style={{ gap: '0.5rem', flexWrap: 'wrap' }}>
        <button type="button" disabled={replanning} onClick={handleReplan}>
          {replanning ? 'Replanning…' : `Replan fresh (${session?.targetMinutes ?? dailyBudgetMinutes} min)`}
        </button>
        <button type="button" className="ghost" onClick={() => setConfirmingClear(true)}>
          Clear today's session
        </button>
      </div>
      <p className="muted" style={{ margin: 0, fontSize: '0.85rem' }}>
        Replan fresh rebuilds today's plan from scratch, without reusing cached planner data.
      </p>
    </>
  );

  return (
    <div className="stack">
      <section className="panel stack">
        <h2 style={{ margin: 0 }}>Today</h2>

        {session === undefined ? (
          <p className="muted">Loading…</p>
        ) : !session ? (
          <>
            <p className="muted">Nothing planned yet today — add some time to get a recommendation.</p>
            {earlierSession ? (
              <p className="muted" style={{ margin: 0 }}>
                The session from {earlierSession.date} is still open (
                {
                  earlierSession.steps.filter(
                    (step) => step.status === 'completed' || step.status === 'skipped' || step.status === 'replaced',
                  ).length
                }
                /
                {earlierSession.steps.length} steps); the bar below resumes it. Starting today's session ends it.
              </p>
            ) : null}
            {planControls}
          </>
        ) : (
          <>
            <p className="muted" style={{ margin: 0 }}>
              {session.targetMinutes} min planned today
            </p>
            <div className="stack" style={{ gap: '0.25rem' }}>
              {session.explanation.map((line, index) => (
                <p key={index} className="muted" style={{ margin: 0 }}>
                  {line}
                </p>
              ))}
            </div>

            {session.steps.length > 0 ? (
              <ol className="stack" style={{ margin: 0, paddingLeft: '1.25rem' }}>
                {session.steps.map((step) => (
                  <li key={step.id}>
                    <span className="muted" style={{ fontSize: '0.8rem' }}>
                      {SESSION_STEP_CATEGORY_LABELS[sessionStepCategory(step)]}:{' '}
                    </span>
                    <strong>{step.label}</strong> — {Math.round(step.estimatedMinutes)} min
                    <span className="status-pill" style={{ marginLeft: '0.5rem' }}>
                      {STEP_STATUS_LABELS[step.status]}
                    </span>
                    <div className="muted" style={{ fontSize: '0.85rem' }}>
                      {step.reason}
                    </div>
                  </li>
                ))}
              </ol>
            ) : null}

            {hasUnsettledStep ? (
              <button type="button" className="primary" onClick={() => navigate(`/session/${session.id}`)}>
                Continue today's session
              </button>
            ) : (
              <p className="muted">
                {session.steps.length === 0
                  ? 'Nothing to recommend with this split right now — see the note above, or adjust "Customize split".'
                  : 'All done for now — add more time below whenever you have it.'}
              </p>
            )}

            {planControls}
          </>
        )}

        <details
          open={splitOpen}
          onToggle={(event) => setSplitOpen((event.target as HTMLDetailsElement).open)}
        >
          <summary>Customize split</summary>
          <div className="stack" style={{ gap: '0.5rem', marginTop: '0.5rem' }}>
            {ALL_SESSION_BUCKETS.map((bucket) => (
              <label key={bucket}>
                {SESSION_BUCKET_LABELS[bucket]}
                <input
                  type="number"
                  min={0}
                  max={100}
                  step={5}
                  value={splitDrafts[bucket] ?? String(Math.round(activeSplit[bucket] * 100))}
                  onChange={(event) => {
                    const raw = event.target.value;
                    setSplitDrafts((prev) => ({ ...prev, [bucket]: raw }));
                    const parsed = Number.parseInt(raw, 10);
                    if (Number.isNaN(parsed) || parsed < 0) return;
                    setCustomSplit({ ...activeSplit, [bucket]: parsed / 100 });
                  }}
                  onBlur={() =>
                    setSplitDrafts((prev) => {
                      const next = { ...prev };
                      delete next[bucket];
                      return next;
                    })
                  }
                />
              </label>
            ))}
            <p className="muted" style={{ margin: 0, fontSize: '0.85rem' }}>
              Split of the added time across these four activities, before the
              orchestrator nudges it toward whatever you've neglected lately.
              Shares are relative, so they don't strictly need to add up to
              100%. Changing this and adding time saves it as your new
              default.
            </p>
            {customSplit ? (
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  setCustomSplit(null);
                  setSplitDrafts({});
                }}
              >
                Reset to saved default
              </button>
            ) : null}
          </div>
        </details>

        <label className="row" style={{ alignItems: 'center', gap: '0.4rem' }}>
          <input
            type="checkbox"
            checked={settings?.quietMode ?? false}
            onChange={(event) => {
              void updateSettings({ quietMode: event.target.checked });
            }}
          />
          <span>
            Quiet mode — can&rsquo;t speak aloud
            <span className="muted" style={{ fontSize: '0.85rem' }}>
              {' '}
              (new sessions skip shadowing)
            </span>
          </span>
        </label>

        <label className="row" style={{ alignItems: 'center', gap: '0.4rem' }}>
          <input
            type="checkbox"
            checked={settings?.pitchAccentPaused ?? false}
            onChange={(event) => {
              void updateSettings({ pitchAccentPaused: event.target.checked });
            }}
          />
          <span>
            Pause pitch accent
            <span className="muted" style={{ fontSize: '0.85rem' }}>
              {' '}
              (let shadowing carry it for now)
            </span>
          </span>
        </label>

        <div className="row" role="group" aria-label="Add time to today's session">
          <button
            type="button"
            className="primary"
            disabled={addingMinutes !== null}
            onClick={() => handleAdd(dailyBudgetMinutes)}
          >
            {addingMinutes === dailyBudgetMinutes
              ? addingLabel
              : session
                ? `+${dailyBudgetMinutes} min`
                : `Start (${dailyBudgetMinutes} min)`}
          </button>
          {TOP_UP_INCREMENTS_MINUTES.map((minutes) => (
            <button
              key={minutes}
              type="button"
              className="ghost"
              disabled={addingMinutes !== null}
              onClick={() => handleAdd(minutes)}
            >
              {addingMinutes === minutes ? addingLabel : `+${minutes} min`}
            </button>
          ))}
        </div>
        {plannerTiming ? (
          <pre className="muted" style={{ margin: 0, fontSize: '0.75rem', whiteSpace: 'pre-wrap' }}>
            {plannerTiming}
          </pre>
        ) : null}
      </section>

      <DailyPracticePanel />

      <WeakWordRevisitExplainer />

      <section className="panel stack">
        <h3 style={{ margin: 0 }}>Learning balance (last 14 days)</h3>
        {balance === undefined ? (
          <p className="muted">Loading…</p>
        ) : (
          ALL_SESSION_BUCKETS.map((bucket) => {
            const entry = balance.find((item) => item.bucket === bucket);
            const fillPercent = entry ? Math.round((1 - entry.neglectScore) * 100) : 0;
            return (
              <div key={bucket} className="stack" style={{ gap: '0.25rem' }}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span>{SESSION_BUCKET_LABELS[bucket]}</span>
                  <span className="muted" style={{ fontSize: '0.85rem' }}>
                    {formatDaysSince(entry?.daysSinceLast ?? null)}
                  </span>
                </div>
                <div className="progress-bar">
                  <span style={{ width: `${fillPercent}%` }} />
                </div>
              </div>
            );
          })
        )}
      </section>

      <section className="panel">
        <div className="row" style={{ flexWrap: 'wrap' }}>
          {SHORTCUTS.filter(
            (shortcut) => shortcut.to !== '/pitch-accent' || !(settings?.pitchAccentPaused ?? false),
          ).map((shortcut) => (
            <Link key={shortcut.to} to={shortcut.to} className="list-card" style={{ flex: '1 0 auto' }}>
              {shortcut.label}
            </Link>
          ))}
        </div>
      </section>
    </div>
  );
}
