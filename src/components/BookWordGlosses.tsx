import { withDbReopenOnStale } from '../db/database';
import { useLiveQuery } from 'dexie-react-hooks';
import { useCallback, useEffect, useRef, useState } from 'react';

import { ASSIST_CONCURRENCY_KEY, readStoredConcurrency } from '../lib/assistRun';
import { cancelAssistRun, deleteAssistRun, getAssistRun, startBookGlossRun, type AssistRunStatus } from '../lib/miningApi';
import { applyBookGlossReplies, countBookSentencesNeedingGloss, planBookGlossRun } from '../lib/sentenceGlossFill';

const runIdFor = (bookId: string) => `book-glosses-${bookId}`;

/**
 * Book-wide word glosses through the box assistant: finds sentences whose content words
 * have no stored gloss or saved meaning (the words the Reader's word help would drop) and
 * asks the assistant for short in-context meanings, one call per sentence. The run lives
 * on the box, so it keeps going when this page closes or the app is backgrounded; each
 * finished reply is saved onto the sentence whenever this page next sees it. Stopping or
 * failing keeps the work done and a rerun picks up the rest.
 */
export function BookWordGlosses({ bookId }: { bookId: string }) {
  const [run, setRun] = useState<AssistRunStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const runRef = useRef<AssistRunStatus | null>(null);
  runRef.current = run;
  const applyingRef = useRef(false);
  const appliedCountRef = useRef(-1);

  // Re-counts as sentences gain glosses (live query over the sentence table).
  const remaining = useLiveQuery(() => countBookSentencesNeedingGloss(bookId), [bookId]);

  const applyReplies = useCallback(
    async (next: AssistRunStatus) => {
      const replies = next.extraReplies ?? {};
      const count = Object.keys(replies).length;
      if (applyingRef.current || count === appliedCountRef.current) return;
      applyingRef.current = true;
      try {
        await withDbReopenOnStale(() => applyBookGlossReplies(bookId, replies));
        appliedCountRef.current = count;
      } catch (error) {
        setStatus(error instanceof Error ? error.message : 'Could not save the glosses.');
      } finally {
        applyingRef.current = false;
      }
    },
    [bookId],
  );

  // Pick up a run started earlier (or on another device) and apply what it has finished so far.
  useEffect(() => {
    let stopped = false;
    const poll = async () => {
      try {
        const next = await getAssistRun(runIdFor(bookId));
        if (stopped) return;
        setRun(next);
        if (next) await applyReplies(next);
      } catch {
        // box unreachable (off the tailnet): keep the last known state
      }
    };
    void poll();
    const timer = setInterval(() => {
      if (!runRef.current || runRef.current.status === 'running') void poll();
    }, 3000);
    // Coming back from another app: catch up straight away instead of waiting for the next tick.
    const onVisible = () => {
      if (document.visibilityState === 'visible') void poll();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [bookId, applyReplies]);

  async function start() {
    setBusy(true);
    setStatus(null);
    try {
      const glossSentences = await planBookGlossRun(bookId);
      if (glossSentences.length === 0) {
        setStatus('Nothing left to gloss.');
        return;
      }
      // A finished run's replies are already applied; start fresh so sentences it failed on get retried.
      await deleteAssistRun(runIdFor(bookId));
      appliedCountRef.current = -1;
      setRun(await startBookGlossRun({ runId: runIdFor(bookId), glossSentences, concurrency: readStoredConcurrency() }));
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Could not start the assistant.');
    } finally {
      setBusy(false);
    }
  }

  const finished = Object.keys(run?.extraReplies ?? {}).length;
  const running = run?.status === 'running';
  const hasLeftover = run !== null && !running && remaining !== undefined && remaining > 0;

  if (remaining === undefined || (remaining === 0 && !running && !status)) return null;

  return (
    <section className="panel stack">
      <h3 style={{ margin: 0 }}>Word glosses</h3>
      <p className="muted" style={{ margin: 0 }}>
        {remaining} sentence{remaining === 1 ? '' : 's'} in this book have words with no English gloss, so the
        Reader shows no definition for them. The assistant writes short in-context meanings on the server (one call per
        sentence, {readStoredConcurrency()} at a time — see Agents under Generate extras; stored under{' '}
        <code>{ASSIST_CONCURRENCY_KEY}</code>), so it keeps going if you leave this page or switch apps. Come back to
        see progress; results are saved onto the sentences as they finish.
      </p>
      <div className="row" style={{ gap: '0.5rem', alignItems: 'center' }}>
        {running ? (
          <button type="button" className="ghost" onClick={() => void cancelAssistRun(runIdFor(bookId))}>
            Stop
          </button>
        ) : (
          <button type="button" disabled={busy || remaining === 0} onClick={() => void start()}>
            {hasLeftover ? 'Add the rest' : 'Add word glosses'}
          </button>
        )}
        {run ? (
          <span className="muted">
            {running ? `Working: ${run.progress || 'starting…'}` : run.status === 'done' ? 'Finished.' : `Stopped (${run.status}).`}{' '}
            {finished} done
          </span>
        ) : null}
      </div>
      {run?.failure ? <p className="error" style={{ margin: 0 }}>{run.failure}</p> : null}
      {status ? <p className="muted" style={{ margin: 0 }}>{status}</p> : null}
    </section>
  );
}
