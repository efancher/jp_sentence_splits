/**
 * The whole "Send to assistant" pipeline for Quick import as one resumable
 * run: segment+translate in parts, then every ticked extra. Pure and
 * node-safe — it runs on the mining box (`scripts/assist-run.ts`) so the
 * browser can close; the page just starts a run and polls its state.
 * The state is the only thing that persists, and is saved after every
 * finished piece, so a stopped/failed/interrupted run resumes without
 * repeating work.
 */
import { chunkTranscript, clampConcurrency, describeStop, mergeChunkReplies, otherFailures, runSegmentChunks } from './assistChunks';
import { applyCorrections, runCorrectionChunks, type AppliedCorrection } from './assistCorrection';
import { mergeExtraReplies, planExtraTasks, runExtraTasks, type ExtrasSentence } from './assistExtras';
import { splitCombinedReply, type CombinedPromptOptions, type CombinedReplySections } from './combinedImportPrompt';
import { parseAiCombinedReply } from './miningQuickImport';
import type { WizardTranscriptSeg } from './miningTranscript';

export type AssistRunStatus = 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';

export const ASSIST_CONCURRENCY_KEY = 'quickmine.assistConcurrency';

/** The learner's saved "agents at once" choice (browser only; 1 when unset). */
export function readStoredConcurrency(): number {
  return clampConcurrency(Number(localStorage.getItem(ASSIST_CONCURRENCY_KEY)));
}

export type AssistBackend = 'auto' | 'codex' | 'claude' | 'opencode';

export interface AssistRunSpec {
  transcript: WizardTranscriptSeg[];
  options: CombinedPromptOptions;
  /** Which CLI to try first on the box; the other stays as backup. Absent = "auto" (box default order). */
  backend?: AssistBackend;
  /** Assistant calls in flight at once (1–5; the box may cap it lower). Absent = 1. */
  concurrency?: number;
  /** Unattended import: the box reads the transcript from the mining job once it is ready and cuts the clips afterwards. */
  autopilot?: boolean;
}

/** "Sentences: 3 of 8 parts done, 2 running — codex" when calls overlap; the single-call wording otherwise. */
export function parallelProgress(label: string, done: number, total: number, running: number): string {
  return `${label}: ${done} of ${total} parts done, ${running} running`;
}

export interface AssistRunState {
  status: AssistRunStatus;
  phase: 'corrections' | 'sentences' | 'extras' | null;
  /** Human-readable line for the UI, e.g. "Part 2 of 5 — codex". */
  progress: string;
  failure: string | null;
  /** Finished segment parts by chunk index (null = still to do). */
  segmentReplies: (string | null)[];
  /** Finished recognition-fix parts by chunk index (null = still to do). */
  correctionReplies: (string | null)[];
  /** Minimal diffs actually applied to the transcript — the audit trail. */
  corrections: AppliedCorrection[];
  /** Finished extra pieces by task id. */
  extraReplies: Record<string, string>;
  /** Merged `=== SENTENCES ===` reply, set once every segment part is done. */
  sentencesReply: string | null;
  /** Merged extras so far (complete once status is `done`). */
  extras: CombinedReplySections | null;
  /** The assistant call in flight; `startedAt` (ms) lets the UI tick an elapsed clock between polls. */
  live?: AssistLive | null;
  /** Newest-last activity log: finished calls, failovers, rejected replies. */
  log?: AssistLogEntry[];
  /** Autopilot runs only: the unattended steps around the assistant (see `assistAutopilot.ts`). */
  autopilot?: AutopilotProgress | null;
  updatedAt: number;
}

export interface AutopilotProgress {
  /** waiting = source still downloading/transcribing; ready = clips cut, review can start at once. */
  stage: 'waiting' | 'assistant' | 'clipping' | 'ready' | 'failed';
  done: number;
  total: number;
  /** Why clipping failed; the review page then cuts the clips itself as before. */
  error?: string | null;
}

export interface AssistLive {
  backend: string | null;
  startedAt: number | null;
  timeoutSeconds: number | null;
}

export interface AssistLogEntry {
  at: number;
  text: string;
}

const MAX_LOG_ENTRIES = 30;

/** State patch that appends one line to the activity log. */
export function logPatch(state: Pick<AssistRunState, 'log'>, text: string): Pick<AssistRunState, 'log'> {
  return {
    log: [...(state.log ?? []), { at: Date.now(), text }].slice(-MAX_LOG_ENTRIES),
  };
}

export function emptyAssistRunState(): AssistRunState {
  return {
    status: 'running',
    phase: null,
    progress: 'Starting…',
    failure: null,
    segmentReplies: [],
    correctionReplies: [],
    corrections: [],
    extraReplies: {},
    sentencesReply: null,
    extras: null,
    live: null,
    log: [],
    updatedAt: Date.now(),
  };
}

export async function runAssistPipeline(input: {
  spec: AssistRunSpec;
  state: AssistRunState;
  run: (prompt: string, label?: string) => Promise<{ reply: string; backend: string | null }>;
  save: (state: AssistRunState) => void;
  isCancelled: () => boolean;
}): Promise<AssistRunState> {
  const { spec, run } = input;
  const state = input.state;
  const update = (patch: Partial<AssistRunState>) => {
    Object.assign(state, patch, { updatedAt: Date.now() });
    input.save(state);
  };
  const concurrency = clampConcurrency(spec.concurrency);
  const via = (backend: string | null) => (backend ? ` — ${backend}` : ' — asking the assistant…');

  const chunks = chunkTranscript(spec.transcript);
  if (state.segmentReplies.length !== chunks.length) {
    update({
      segmentReplies: chunks.map(() => null),
      correctionReplies: chunks.map(() => null),
      corrections: [],
      sentencesReply: null,
      extras: null,
    });
  }
  update({ status: 'running', phase: 'sentences', failure: null });

  let workingChunks = chunks;
  if (!state.sentencesReply) {
    const correctionsFit = Array.isArray(state.correctionReplies) && state.correctionReplies.length === chunks.length;
    if (!correctionsFit) {
      update({ correctionReplies: chunks.map(() => null), corrections: [] });
    }
    update({ phase: 'corrections' });
    const corrResult = await runCorrectionChunks({
      chunks,
      replies: correctionsFit ? state.correctionReplies : [],
      run,
      onChunkDone: (index, reply) => {
        const correctionReplies = [...(state.correctionReplies ?? [])];
        correctionReplies[index] = reply;
        update({ correctionReplies });
      },
      onProgress: (index, total, backend) =>
        update({ progress: `Corrections: part ${index + 1} of ${total}${via(backend)}` }),
      onNote: (text) => update(logPatch(state, text)),
      isCancelled: input.isCancelled,
      concurrency,
    });
    if (corrResult.cancelled) {
      update({ status: 'cancelled', progress: 'Stopped.' });
      return state;
    }
    const { segs: correctedTranscript, applied } = applyCorrections(
      spec.transcript,
      corrResult.corrections.flat(),
    );
    if (applied.length > 0) {
      workingChunks = chunkTranscript(correctedTranscript);
      update({ corrections: applied });
      update(logPatch(state, `Recognition fixes: ${applied.length} applied and logged.`));
    }

    update({ status: 'running', phase: 'sentences', failure: null });
    const result = await runSegmentChunks({
      chunks: workingChunks,
      replies: state.segmentReplies,
      run,
      onChunkDone: (index, reply) => {
        const segmentReplies = [...state.segmentReplies];
        segmentReplies[index] = reply;
        update({ segmentReplies });
      },
      concurrency,
      onProgress: (p) =>
        update({
          progress:
            concurrency > 1
              ? parallelProgress(
                  'Sentences',
                  state.segmentReplies.filter(Boolean).length,
                  p.total,
                  Math.min(concurrency, p.total - state.segmentReplies.filter(Boolean).length),
                )
              : `Sentences: part ${p.index + 1} of ${p.total}${
                  p.attempt > 1 ? ` (retry ${p.attempt - 1})` : ''
                }${via(p.backend)}`,
        }),
      onNote: (text) => update(logPatch(state, text)),
      isCancelled: input.isCancelled,
    });
    if (result.cancelled) {
      update({ status: 'cancelled', progress: 'Stopped.' });
      return state;
    }
    if (result.failure) {
      const done = result.replies.filter(Boolean).length;
      update({
        status: 'failed',
        progress: '',
        failure: describeStop(
          `part ${result.failure.index + 1} of ${chunks.length}`,
          result.failure.error,
          `${done} part${done === 1 ? '' : 's'} saved`,
        ),
      });
      return state;
    }
    update({
      sentencesReply: mergeChunkReplies(result.replies.filter((r): r is string => r !== null)),
    });
  }

  const wantsExtras = Object.values(spec.options).some(Boolean);
  if (!wantsExtras) {
    update({ status: 'done', phase: null, progress: '' });
    return state;
  }

  const rows = parseAiCombinedReply(
    splitCombinedReply(state.sentencesReply ?? '').sentences,
    spec.transcript.at(-1)?.endMs ?? 0,
  );
  const sentences: ExtrasSentence[] = rows.map((row, index) => ({
    handle: index + 1,
    japanese: row.japanese,
    translation: row.translation,
  }));
  const tasks = planExtraTasks(sentences, spec.options);
  update({ phase: 'extras' });
  const result = await runExtraTasks({
    tasks,
    sentences,
    replies: state.extraReplies,
    run,
    concurrency,
    onTaskDone: (taskId, reply) => {
      const extraReplies = { ...state.extraReplies, [taskId]: reply };
      update({ extraReplies, extras: mergeExtraReplies(tasks, extraReplies) });
    },
    onProgress: (p) =>
      update({
        progress:
          concurrency > 1
            ? parallelProgress(
                'Extras',
                Object.keys(state.extraReplies).length,
                p.total,
                Math.min(concurrency, p.total - Object.keys(state.extraReplies).length),
              )
            : `Extras: ${p.task.heading.toLowerCase()} ${p.task.from}–${p.task.to} (${p.position + 1} of ${p.total})${
                p.attempt > 1 ? `, retry ${p.attempt - 1}` : ''
              }${via(p.backend)}`,
      }),
    onNote: (text) => update(logPatch(state, text)),
    isCancelled: input.isCancelled,
  });
  if (result.cancelled) {
    update({ status: 'cancelled', progress: 'Stopped.' });
    return state;
  }
  if (result.failure) {
    const done = Object.keys(result.replies).length;
    update({
      status: 'failed',
      progress: '',
      failure: describeStop(
        `${result.failure.task.heading.toLowerCase()} S${result.failure.task.from}–S${result.failure.task.to}`,
        result.failure.error,
        `${done} of ${tasks.length} extra parts saved${otherFailures(result.failures)}`,
      ),
    });
    return state;
  }
  update({
    status: 'done',
    phase: null,
    progress: '',
    extras: mergeExtraReplies(tasks, result.replies),
  });
  return state;
}
