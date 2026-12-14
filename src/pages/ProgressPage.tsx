import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import {
  getFsrsConfidenceSnapshot,
  getStuckSentenceSnapshot,
  getProgressReport,
  getOpenContentReports,
  getEpisodeProgress,
  getSentenceLessonReport,
  resolveContentReport,
  getFollowUpEffect,
  getStepUsefulness,
  getGrammarStrengthReport,
  getWriteCheckReport,
  getReviewTroubleReport,
  getIPlusOneStatus,
  type IPlusOneStatusReport,
} from '../db/repository';
import { EPISODE_STAGE_LABELS, EPISODE_STAGE_ORDER } from '../lib/episodeProgress';
import type { TrendDirection } from '../lib/pronunciationProfile';
import type { WeekBucket } from '../lib/progressReport';
import { LEVEL_NAMES, summariseGloss } from '../lib/glossSkill';
import { listGlossDecisions } from '../db/repository';
import { SHADOW_POOL_BOOK_LIMIT } from '../lib/sessionPlannerConfig';
import type { StuckReason } from '../lib/stuckSentences';

/**
 * Where the learner stands on the i+1 path: sentences with nothing new, the next sentence that brings new words and
 * how many sentences those words would open. Computed when opened (it scores every sentence), not live.
 */
function IPlusOnePanel() {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<IPlusOneStatusReport | null>(null);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void getIPlusOneStatus().then((result) => {
      if (!cancelled) setStatus(result);
    });
    return () => {
      cancelled = true;
    };
  }, [open]);
  return (
    <details className="panel stack" aria-label="i+1 status" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <strong>i+1: what's next</strong>
        {status ? <span className="muted"> · {status.readyNow} with nothing new</span> : null}
      </summary>
      {open && !status ? <p className="muted">Scoring sentences…</p> : null}
      {status ? (
        <>
          <StatRow
            label="Sentences with nothing new"
            value={String(status.readyNow)}
            hint={`${status.beforeNext} of them come before the next sentence that brings new words.`}
          />
          <StatRow label="One or two new pieces away" value={String(status.nearlyReady)} />
          <StatRow label="Three or more away" value={String(status.further)} />
          {status.next.length === 0 ? (
            <p className="muted">No waiting sentence has new words — everything left is already within reach.</p>
          ) : (
            <>
              <h4 style={{ margin: 0 }}>Next sentences with new words</h4>
              {status.next.map((step, index) => (
                <article key={step.sentenceId} className="list-card stack">
                  {step.bookId ? (
                    <Link to={`/books/${step.bookId}/analyze/${step.sentenceId}`} lang="ja">
                      {step.japanese}
                    </Link>
                  ) : (
                    <span lang="ja">{step.japanese}</span>
                  )}
                  <span className="muted">{step.translation}</span>
                  <span className="muted" style={{ fontSize: '0.85rem' }}>
                    New here: {step.newPieces.join(', ')} · unlocks {step.unlocks} more{' '}
                    {step.unlocks === 1 ? 'sentence' : 'sentences'}
                    {index > 0 ? ' (after the steps above)' : ''}
                  </span>
                </article>
              ))}
            </>
          )}
        </>
      ) : null}
    </details>
  );
}

/**
 * "How am I doing" progress screen. Read-only; every number is recomputed from
 * evidence already logged (sentence-learning events, planner sessions, `Review`
 * rows for the cards that remain, shadowing summaries) by the repository, so
 * there's nothing to seed. Panels follow the sentence-led flow (lessons, Write
 * check, episodes, step usefulness); the retired word/grammar drill panels were
 * removed 2026-12 (their rows and reviews are still kept). The `.progress-bar`
 * meter is reused rather than a charting dependency.
 */

function formatPercent(value: number | null): string {
  return value === null ? '—' : `${Math.round(value * 100)}%`;
}

function trendLabel(trend: TrendDirection): string {
  switch (trend) {
    case 'improving':
      return 'improving';
    case 'worsening':
      return 'getting worse';
    case 'steady':
      return 'holding steady';
    case 'insufficient_data':
      return 'not enough data yet';
  }
}

const STUCK_REASON_COPY: Record<StuckReason, { label: string; hint: string }> = {
  held_back: { label: 'Only in shelved books', hint: 'every book holding it is archived or suspended' },
  no_audio: { label: 'No native audio', hint: 'no shadowing, Ear tiles or Dictation' },
  no_word_analysis: { label: 'No word analysis', hint: 'Ear tiles and Dictation cannot split it into phrases' },
  no_phrase_split: { label: 'Wrong length for listening tools', hint: 'too few or too many phrases for Ear tiles and Dictation' },
  outside_shadow_pool: {
    label: 'Outside the shadowing pool',
    hint: `shadowing only draws from the ${SHADOW_POOL_BOOK_LIMIT} most recently opened books`,
  },
};

function StatRow({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
      <span>
        {label}
        {hint ? (
          <span className="muted" style={{ fontSize: '0.8rem' }}>
            {' '}
            · {hint}
          </span>
        ) : null}
      </span>
      <strong>{value}</strong>
    </div>
  );
}

function WeekBars({
  weeks,
  value,
  format,
}: {
  weeks: WeekBucket[];
  value: (week: WeekBucket) => number;
  format?: (n: number) => string;
}) {
  const max = Math.max(1, ...weeks.map(value));
  return (
    <div className="stack" style={{ gap: '0.35rem' }}>
      {weeks.map((week) => {
        const n = value(week);
        return (
          <div key={week.weekStart} className="stack" style={{ gap: '0.15rem' }}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span className="muted" style={{ fontSize: '0.8rem' }}>
                {new Date(`${week.weekStart}T00:00:00.000Z`).toLocaleDateString(undefined, {
                  month: 'short',
                  day: 'numeric',
                })}
              </span>
              <span className="muted" style={{ fontSize: '0.8rem' }}>
                {format ? format(n) : n}
              </span>
            </div>
            <div className="progress-bar">
              <span style={{ width: `${Math.round((n / max) * 100)}%` }} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Start rungs of the Write check card (see `productionScaffold.ts`). */
const WRITE_RUNG_LABELS: Record<number, string> = {
  0: 'blank',
  1: 'words shown',
  2: 'words and grammar shown',
  3: 'several gaps',
  4: 'one gap',
  5: 'built piece by piece',
};

const TARGET_KIND_LABELS: Record<string, string> = {
  continue_book: 'Analyze',
  sentence_learning: 'Sentence lesson',
  fresh_try: 'Fresh try',
  read_check: 'Read check',
  write_check: 'Write check',
  word_check: 'Word check',
  grammar_check: 'Grammar check',
  reader_tool_tiles: 'Ear tiles',
  reader_tool_dictate: 'Dictation',
  reader_tool_reading: 'Reading check',
  grammar_detail: 'Grammar detail (retired)',
  grammar_noticing: 'Notice grammar',
  shadow: 'Shadow',
  shadow_phrase: 'Shadow a phrase',
  review: 'Due review',
  vocabulary_detail: 'Vocabulary detail (retired)',
  vocabulary_review: 'Confirm vocabulary (retired)',
  game: 'Game break (retired)',
};

export function ProgressPage() {
  const report = useLiveQuery(() => getProgressReport(), []);
  const glossSummary = useLiveQuery(async () => summariseGloss(await listGlossDecisions()), []);
  const fsrsConfidence = useLiveQuery(() => getFsrsConfidenceSnapshot(), []);
  const stepUsefulness = useLiveQuery(() => getStepUsefulness(), []);
  const grammarStrength = useLiveQuery(() => getGrammarStrengthReport(), []);
  const writeCheck = useLiveQuery(() => getWriteCheckReport(), []);
  const followUpEffect = useLiveQuery(() => getFollowUpEffect(), []);
  const troubleReport = useLiveQuery(() => getReviewTroubleReport(), []);
  const stuck = useLiveQuery(() => getStuckSentenceSnapshot(), []);
  const lessonReport = useLiveQuery(() => getSentenceLessonReport(), []);
  const episodeProgress = useLiveQuery(() => getEpisodeProgress(), []);
  const openReports = useLiveQuery(() => getOpenContentReports(), []);

  return (
    <div className="stack">
      <section className="panel stack">
        <h2 style={{ margin: 0 }}>Progress</h2>
        {report === undefined ? (
          <p className="muted">Loading…</p>
        ) : !report.hasData ? (
          <p className="muted">
            Nothing to report yet — do some reviews and shadowing and this screen fills in from the
            evidence they log.
          </p>
        ) : (
          <p className="muted" style={{ margin: 0, fontSize: '0.85rem' }}>
            Sentence and episode progress comes first; word and card statistics below are supporting
            evidence. Everything is recomputed from your activity — nothing here is stored or
            editable.
          </p>
        )}
      </section>

      <IPlusOnePanel />

      {lessonReport?.hasData ? (
        <section className="panel stack" aria-label="Sentence lessons">
          <h3 style={{ margin: 0 }}>Sentence lessons (last {lessonReport.windowDays} days)</h3>
          <StatRow
            label="Lessons planned"
            value={`${lessonReport.planned.lessons} (${lessonReport.planned.completed} done, ${lessonReport.planned.skipped} skipped)`}
            hint="Skipping a lot means the lessons may be too long or off-target."
          />
          <StatRow
            label="Days with no lesson in the plan"
            value={`${lessonReport.planDaysWithoutLessons} of ${lessonReport.planDays}`}
            hint="Only meaningful with 'Plan sentence lessons' on; otherwise expected."
          />
          <StatRow label="Sentences walked through" value={String(lessonReport.outcomes.sentencesWalked)} />
          <StatRow
            label="Gist checks"
            value={`${lessonReport.outcomes.gistHad} of ${lessonReport.outcomes.gistChecks} had it`}
          />
          <StatRow
            label="Said in Japanese without cues"
            value={String(lessonReport.outcomes.sentencesSaidIndependently)}
            hint={`Attempts: written ${lessonReport.outcomes.writtenAttempts}, spoken ${lessonReport.outcomes.spokenAttempts}. Self-judged.`}
          />
          <StatRow
            label="Own sentences with a new meaning"
            value={`${lessonReport.outcomes.transferNewMeaning} of ${lessonReport.outcomes.transferAttempts}`}
            hint="Using a pattern for a different meaning than the lesson sentence. Self-judged, and counted separately from saying the original meaning."
          />
          <StatRow
            label="Recalled in a sentence you hadn't seen"
            value={`${lessonReport.outcomes.heldBackGotIt} of ${lessonReport.outcomes.heldBackChecks}`}
            hint="Masked recall of a target in a different real sentence from the episode. Self-judged; counted separately from practice on the lesson sentence."
          />
          <StatRow
            label="Own sentences re-checked a day or more later"
            value={`${lessonReport.outcomes.recheckNewMeaning} of ${lessonReport.outcomes.rechecks}`}
            hint="Written again from memory on a later day. Self-judged; counted separately from same-day attempts."
          />
          <StatRow
            label="Waiting for a fresh try"
            value={
              lessonReport.backlog.oldestDays === null
                ? '0'
                : `${lessonReport.backlog.readyToRevisit} (oldest ${lessonReport.backlog.oldestDays} days)`
            }
          />
          <StatRow
            label="Flagged prompts"
            value={`${lessonReport.quality.contentReports} on ${lessonReport.quality.reportedSentences} sentences`}
            hint={`Out of ${lessonReport.quality.practicedTargets} target practices. A high share means the prompts need repair.`}
          />
          {openReports && openReports.length > 0 ? (
            <div className="stack" style={{ gap: '0.4rem' }} aria-label="Flagged prompts to review">
              <strong style={{ fontSize: '0.9rem' }}>Flagged prompts to look at ({openReports.length})</strong>
              <p className="muted" style={{ margin: 0, fontSize: '0.8rem' }}>
                Open the sentence to see the prompt again. "Mark fixed" and "Dismiss" only tidy this list — they
                never change the sentence or your progress.
              </p>
              {openReports.map((item) => (
                <div key={item.reportEventId} className="stack" style={{ gap: '0.15rem' }}>
                  <span className="jp">{item.japanese}</span>
                  <span className="muted" style={{ fontSize: '0.8rem' }}>
                    {item.targetLabel ? `${item.targetLabel} · ` : ''}
                    {item.report === 'poor_question' ? 'poor question' : 'another answer works'}
                    {item.learnerAnswer ? ` · you answered: ${item.learnerAnswer}` : ''}
                  </span>
                  <div className="row" style={{ gap: '0.5rem' }}>
                    <Link to={`/books/${item.bookId}/learn/${item.sentenceId}`}>Open sentence</Link>
                    <button type="button" onClick={() => void resolveContentReport(item, 'fixed')}>
                      Mark fixed
                    </button>
                    <button type="button" onClick={() => void resolveContentReport(item, 'dismissed')}>
                      Dismiss
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {episodeProgress && episodeProgress.some((row) => row.reached.walked > 0) ? (
        <section className="panel stack" aria-label="Episodes">
          <h3 style={{ margin: 0 }}>Episodes</h3>
          <p className="muted" style={{ margin: 0, fontSize: '0.8rem' }}>
            How far each chapter's sentences have come: walked through, gist checked, re-checked on
            another day, then said in your own Japanese. Derived from lesson activity; self-judged.
          </p>
          {episodeProgress
            .filter((row) => row.reached.walked > 0)
            .map((row) => (
              <div key={`${row.bookId}:${row.chapterId}`} className="stack" style={{ gap: '0.2rem' }}>
                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
                  <Link to={`/books/${row.bookId}`}>
                    {row.bookTitle} · {row.chapterTitle}
                  </Link>
                  <span className="muted" style={{ fontSize: '0.8rem' }}>
                    {row.reached.walked} of {row.total} started
                  </span>
                </div>
                <div className="progress-bar" aria-hidden="true">
                  <span style={{ width: `${Math.round((row.reached.walked / row.total) * 100)}%` }} />
                </div>
                <span className="muted" style={{ fontSize: '0.8rem' }}>
                  {EPISODE_STAGE_ORDER.filter((stage) => stage !== 'unseen' && stage !== 'walked')
                    .map((stage) => `${EPISODE_STAGE_LABELS[stage]}: ${row.reached[stage]}`)
                    .join(' · ')}
                </span>
              </div>
            ))}
        </section>
      ) : null}

      {report && report.hasData ? (
        <>
          {glossSummary && glossSummary.decisions > 0 ? (
            <section className="panel stack" aria-label="Structure checks">
              <h3 style={{ margin: 0 }}>Structure checks</h3>
              {glossSummary.skills.map((skill) => (
                <StatRow key={skill.skill} label={skill.skill} value={`${LEVEL_NAMES[skill.level]} (${skill.gradable} graded)`} hint={skill.reason} />
              ))}
              <StatRow label="Parked sentences" value={String(glossSummary.parkedSentences)} hint="asked again on the next visit" />
              <StatRow label="Word / form gaps" value={`${glossSummary.blockers.word} / ${glossSummary.blockers.form}`} hint="counted apart from structure" />
              <StatRow label="Felt too easy / right / too hard" value={`${glossSummary.felt.too_easy} / ${glossSummary.felt.right} / ${glossSummary.felt.too_hard}`} />
              {glossSummary.hintRate ? (
                <StatRow label="Hint use, earlier → recent" value={`${Math.round(glossSummary.hintRate.earlier * 100)}% → ${Math.round(glossSummary.hintRate.recent * 100)}%`} />
              ) : null}
              {Object.entries(glossSummary.disputes).map(([rule, count]) => (
                <StatRow key={rule} label={`Disputed ${rule}`} value={String(count)} hint="rule flagged for review" />
              ))}
            </section>
          ) : null}

          <section className="panel stack">
            <h3 style={{ margin: 0 }}>Retention (card reviews)</h3>
            <StatRow
              label={`Recall success (last ${report.retention.windowDays} days)`}
              value={formatPercent(report.retention.windowRate)}
              hint={`${report.retention.recalled} of ${report.retention.scheduledReviews} scheduled reviews`}
            />
            <StatRow
              label="Recall success (all time)"
              value={formatPercent(report.retention.allTimeRate)}
            />
            <p className="muted" style={{ margin: 0, fontSize: '0.8rem' }}>
              Share of scheduled reviews you passed (any rating other than "Again"). Natural
              encounters aren't counted.
            </p>
          </section>

          <section className="panel stack">
            <h3 style={{ margin: 0 }}>Shadowing</h3>
            {report.shadowing.attemptsAnalyzed === 0 ? (
              <p className="muted">No analyzed attempts yet.</p>
            ) : (
              <>
                <StatRow
                  label="Analyzed attempts"
                  value={String(report.shadowing.attemptsAnalyzed)}
                  hint={`${report.shadowing.sentencesPracticed} sentences`}
                />
                <StatRow label="Timing trend" value={trendLabel(report.shadowing.timingTrend)} />
                <StatRow label="Pitch trend" value={trendLabel(report.shadowing.pitchTrend)} />
              </>
            )}
          </section>

          <section className="panel stack">
            <h3 style={{ margin: 0 }}>Card reviews per week</h3>
            <WeekBars weeks={report.weeks} value={(week) => week.reviews} />
          </section>

        </>
      ) : null}

      {writeCheck?.hasData ? (
        <section className="panel stack" aria-label="Write check">
          <h3 style={{ margin: 0 }}>Write check (last {writeCheck.windowDays} days)</h3>
          <StatRow
            label="Sentences written"
            value={String(writeCheck.attempts.total)}
            hint={`${writeCheck.sentencesAttemptedAllTime} sentences tried in all, ${writeCheck.sentencesLatestEasy} last rated Easy. Your own rating, not the judge's.`}
          />
          {writeCheck.attempts.total > 0 ? (
            <>
              <StatRow
                label="Easy / Struggled / Needed help"
                value={`${writeCheck.attempts.easy} / ${writeCheck.attempts.struggled} / ${writeCheck.attempts.neededHelp}`}
              />
              <StatRow
                label="Written with no hint or answer opened"
                value={`${writeCheck.unaidedAttempts} of ${writeCheck.attempts.total}`}
              />
              {writeCheck.byStartRung.map((row) => (
                <StatRow
                  key={row.rung}
                  label={`Started at ${WRITE_RUNG_LABELS[row.rung] ?? `rung ${row.rung}`}`}
                  value={`${row.easy} of ${row.attempts} easy`}
                />
              ))}
            </>
          ) : null}
          {writeCheck.pieceDrills.sessions > 0 ? (
            <StatRow
              label="Piece drills"
              value={`${writeCheck.pieceDrills.piecesKnown} got it, ${writeCheck.pieceDrills.piecesNotYet} not yet`}
              hint={`${writeCheck.pieceDrills.sessions} drill session${writeCheck.pieceDrills.sessions === 1 ? '' : 's'}`}
            />
          ) : null}
          {writeCheck.variations > 0 ? (
            <StatRow label="Variation prompts tried" value={String(writeCheck.variations)} hint="same pattern, one thing changed; never moves your starting rung or timing" />
          ) : null}
          {writeCheck.judgeDisagreed > 0 ? (
            <StatRow label="Disagreed with the judge" value={`${writeCheck.judgeDisagreed} of ${writeCheck.attempts.total}`} hint="worth checking those sentences' prompts" />
          ) : null}
          <StatRow
            label="Planned Write checks"
            value={`${writeCheck.planned.completed} done, ${writeCheck.planned.skipped} skipped`}
            hint={writeCheck.planned.pending > 0 ? `${writeCheck.planned.pending} still waiting` : undefined}
          />
          <p className="muted" style={{ margin: 0, fontSize: '0.8rem' }}>
            Whole-sentence attempts only; piece drills and variations are counted apart and nothing
            here grades a card. A sentence starts at a lower rung (less help) after two Easy attempts.
          </p>
        </section>
      ) : null}

      <section className="panel stack">
        <h3 style={{ margin: 0 }}>Card reviews (FSRS confidence)</h3>
        {fsrsConfidence === undefined ? (
          <p className="muted">Loading…</p>
        ) : !fsrsConfidence.hasData ? (
          <p className="muted">No active study items yet.</p>
        ) : (
          <>
            <StatRow
              label="Average predicted recall right now"
              value={formatPercent(fsrsConfidence.averageRetrievability)}
              hint={`${fsrsConfidence.activeCount} active items`}
            />
            {fsrsConfidence.buckets.map((bucket) => (
              <StatRow key={bucket.label} label={bucket.label} value={String(bucket.count)} />
            ))}
            <p className="muted" style={{ margin: 0, fontSize: '0.8rem' }}>
              FSRS's own live estimate of how likely you are to recall each active item right
              now — a lot piled in the low buckets means reviews are lagging behind schedule;
              everything at 95%+ means you're reviewing more than the schedule needs.
            </p>
          </>
        )}
      </section>

      <section className="panel stack">
        <h3 style={{ margin: 0 }}>Step usefulness</h3>
        {stepUsefulness === undefined ? (
          <p className="muted">Loading…</p>
        ) : !stepUsefulness.hasData ? (
          <p className="muted">No settled session steps yet.</p>
        ) : (
          <>
            {stepUsefulness.rows.map((row) => (
              <StatRow
                key={row.targetKind}
                label={`${TARGET_KIND_LABELS[row.targetKind] ?? row.targetKind} — skip rate`}
                value={formatPercent(row.skipRate)}
                hint={`${row.completed} done, ${row.skipped} skipped`}
              />
            ))}
            <p className="muted" style={{ margin: 0, fontSize: '0.8rem' }}>
              Last {stepUsefulness.windowDays} days — which planner step kinds actually get done
              vs. quietly skipped every time.
            </p>
          </>
        )}
      </section>

      <section className="panel stack">
        <h3 style={{ margin: 0 }}>Grammar strength</h3>
        {grammarStrength === undefined ? (
          <p className="muted">Loading…</p>
        ) : grammarStrength.counts.unchecked + grammarStrength.counts.shaky + grammarStrength.counts.solid === 0 ? (
          <p className="muted">No grammar patterns linked to sentences yet.</p>
        ) : (
          <>
            <StatRow label="Solid" value={String(grammarStrength.counts.solid)} hint="patterns you've shown you know" />
            <StatRow label="Shaky" value={String(grammarStrength.counts.shaky)} hint="some evidence, not yet solid" />
            <StatRow label="Unchecked" value={String(grammarStrength.counts.unchecked)} hint="no tap, check or review yet" />
            {grammarStrength.weakest.map((row) => (
              <StatRow
                key={row.patternId}
                label={row.name}
                value={`${Math.round(row.strength * 100)}%`}
                hint={`${row.sentences} sentence${row.sentences === 1 ? '' : 's'}`}
              />
            ))}
            <p className="muted" style={{ margin: 0, fontSize: '0.8rem' }}>
              From your reader taps and Grammar checks, the same signal that marks patterns in the reader and
              brings sentences back. Untapped patterns are unseen, not weak.
            </p>
          </>
        )}
      </section>

      <section className="panel stack">
        <h3 style={{ margin: 0 }}>After a follow-up offer</h3>
        {followUpEffect === undefined ? (
          <p className="muted">Loading…</p>
        ) : !followUpEffect.hasData ? (
          <p className="muted">
            No offers yet. Answer “Needed help” on a reader Read check to be offered a follow-up.
          </p>
        ) : (
          <>
            {followUpEffect.rows.map((row) => (
              <StatRow
                key={`${row.tool}:${row.source}`}
                label={`${row.label} (${row.aspect}) — ${row.source === 'random' ? 'random draw' : row.source === 'learner' ? 'you named the cause' : 'by rule'}`}
                value={`${row.offers} offer${row.offers === 1 ? '' : 's'}`}
                hint={[
                  `${row.taken} opened`,
                  `next Read check: ${row.readNext === 0 ? 'none yet' : `${row.readGotIt}/${row.readNext} got it`}`,
                  `next listening: ${row.listenNext === 0 ? 'none yet' : `${row.listenGotIt}/${row.listenNext} clean`}`,
                  `next Word check: ${row.meaningNext === 0 ? 'none yet' : `${row.meaningGotIt}/${row.meaningNext} got it`}`,
                  `next shadow: ${row.pronNext === 0 ? 'none yet' : `${row.pronGotIt} good, ${row.pronClose} close, ${row.pronNext - row.pronGotIt - row.pronClose} not good`}`,
                ].join(' · ')}
              />
            ))}
            <p className="muted" style={{ margin: 0, fontSize: '0.8rem' }}>
              {followUpEffect.totalOffers} offers. Compare tools only on the random-draw rows; by-rule offers
              were picked for a reason, so they mix the tool with the situation. Shadowing counts as
              opened once you rate the sentence or a phrase from the reader. Read check looks 14 days ahead; the others 7.
              Few events from one learner show a hint, not proof.
            </p>
          </>
        )}
      </section>

      <section className="panel stack">
        <h3 style={{ margin: 0 }}>Review trouble tags</h3>
        {troubleReport === undefined ? (
          <p className="muted">Loading…</p>
        ) : !troubleReport.hasData ? (
          <p className="muted">
            No tags yet. Tap “Trouble with” on a review card to start (this device only).
          </p>
        ) : (
          <>
            <StatRow
              label="Misses you tagged"
              value={`${troubleReport.taggedMisses} of ${troubleReport.missReviews}`}
              hint="Hard/Again reviews since your first tag"
            />
            {troubleReport.tags.map((row) => (
              <StatRow key={row.tag} label={row.label} value={String(row.count)} />
            ))}
            <StatRow
              label="Fresh tries done"
              value={`${troubleReport.freshTry.done} of ${troubleReport.freshTry.queued}`}
              hint="queued from Reading/Meaning/Kanji"
            />
            <StatRow
              label="Shadowing done"
              value={`${troubleReport.shadow.done} of ${troubleReport.shadow.queued}`}
              hint="queued from Sound"
            />
            <StatRow
              label="Next review good/easy, follow-up done first"
              value={`${troubleReport.followedUp.nextGoodOrEasy} of ${troubleReport.followedUp.n}`}
            />
            <StatRow
              label="Next review good/easy, follow-up not done"
              value={`${troubleReport.notFollowedUp.nextGoodOrEasy} of ${troubleReport.notFollowedUp.n}`}
            />
            <p className="muted" style={{ margin: 0, fontSize: '0.8rem' }}>
              Small numbers, and not a controlled comparison: cards you got to follow up may simply
              have been the easier ones. Use it to see whether you use the tags and finish the
              follow-ups, not to prove they work. Tags are logged on this device only.
            </p>
          </>
        )}
      </section>

      <section className="panel stack">
        <h3 style={{ margin: 0 }}>What's stuck</h3>
        {stuck === undefined ? (
          <p className="muted">Loading…</p>
        ) : stuck.metCount === 0 ? (
          <p className="muted">Nothing to check yet — start a sentence in a book first.</p>
        ) : (
          <>
            <p className="muted" style={{ margin: 0, fontSize: '0.8rem' }}>
              Of the {stuck.metCount} sentence{stuck.metCount === 1 ? '' : 's'} you've met, how many one
              specific requirement keeps out of a planned step.
            </p>
            {stuck.rows.map((row) => (
              <div key={row.reason} className="stack" style={{ gap: '0.2rem' }}>
                <StatRow
                  label={STUCK_REASON_COPY[row.reason].label}
                  value={String(row.count)}
                  hint={STUCK_REASON_COPY[row.reason].hint}
                />
                {row.examples.length > 0 ? (
                  <div className="muted" style={{ fontSize: '0.8rem' }}>
                    e.g.{' '}
                    {row.examples.map((example, index) => (
                      <span key={example.sentenceId}>
                        {index > 0 ? ' · ' : ''}
                        <Link to={`/sentences/${example.sentenceId}/deep-dive`} className="jp">
                          {example.preview || example.sentenceId}
                        </Link>
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            ))}
          </>
        )}
      </section>

    </div>
  );
}
