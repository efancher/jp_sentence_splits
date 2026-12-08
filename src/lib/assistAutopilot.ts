/**
 * Unattended Quick import, run box-side by `scripts/assist-run.ts`: wait for
 * the mining job's download/transcription, run the assistant, parse its
 * sentences and cut every clip, so the phone only has to review and save.
 *
 * Everything is checkpointed (the assistant pieces in the run state, the clips
 * in the mining service's clip batch/cache), so re-starting a run with the same
 * id resumes where it stopped. Cutting failures never fail the run: the review
 * page falls back to cutting the clips itself exactly as before.
 */
import { splitCombinedReply } from './combinedImportPrompt';
import { parseAiCombinedReply } from './miningQuickImport';
import type { WizardTranscriptSeg } from './miningTranscript';
import type { AssistRunSpec, AssistRunState, AssistRunStatus, AutopilotProgress } from './assistRun';

export interface AutopilotJob {
  status: string;
  error?: string | null;
  transcript?: { text: string; startMs: number; endMs: number; isAuto?: boolean; lowConfidence?: boolean }[] | null;
}

export interface ClipBatchRow {
  japanese: string;
  english?: string;
  startMs: number;
  endMs: number;
}

export interface ClipBatchProgress {
  status: 'running' | 'done' | 'failed';
  total: number;
  done: number;
  error?: string | null;
}

export interface AutopilotApi {
  getJob(): Promise<AutopilotJob>;
  startClipBatch(rows: ClipBatchRow[]): Promise<ClipBatchProgress>;
  getClipBatch(): Promise<ClipBatchProgress>;
  sleep(ms: number): Promise<void>;
}

/** The rows the review page builds from a finished sentences reply (same parse, so the clip cache keys match). */
export function rowsForClipping(sentencesReply: string, transcript: WizardTranscriptSeg[]): ClipBatchRow[] {
  const fallbackEndMs = transcript.at(-1)?.endMs ?? 0;
  const parsed = parseAiCombinedReply(splitCombinedReply(sentencesReply).sentences, fallbackEndMs);
  return parsed.map((row) => ({
    japanese: row.japanese,
    english: row.translation.trim() || undefined,
    startMs: row.startMs,
    endMs: row.endMs,
  }));
}

export function transcriptFromAutopilotJob(job: AutopilotJob): WizardTranscriptSeg[] {
  return (job.transcript ?? []).map((seg) => ({
    text: seg.text,
    startMs: seg.startMs,
    endMs: seg.endMs,
    isAuto: seg.isAuto ?? false,
    lowConfidence: seg.lowConfidence ?? false,
  }));
}

const POLL_MS = 3000;
const MAX_CLIP_RESTARTS = 1;

export async function runAutopilot(input: {
  spec: AssistRunSpec;
  state: AssistRunState;
  api: AutopilotApi;
  /** Runs the assistant pipeline for the spec; resolves once `state` holds its outcome. */
  runAssist: (spec: AssistRunSpec) => Promise<void>;
  save: (state: AssistRunState) => void;
  isCancelled: () => boolean;
}): Promise<void> {
  const { api, state } = input;
  const setProgress = (patch: Partial<AutopilotProgress> & Pick<AutopilotProgress, 'stage'>) => {
    state.autopilot = { done: 0, total: 0, error: null, ...patch };
    state.updatedAt = Date.now();
    input.save(state);
  };

  state.status = 'running';
  state.progress = 'Waiting for the download and transcription…';
  setProgress({ stage: 'waiting' });
  let job = await api.getJob();
  while (job.status !== 'ready') {
    if (job.status === 'error') throw new Error(job.error ?? 'The download or transcription failed.');
    if (input.isCancelled()) throw new Error('Cancelled');
    await api.sleep(POLL_MS);
    job = await api.getJob();
  }
  const transcript = transcriptFromAutopilotJob(job);
  if (transcript.length === 0) throw new Error('The transcript is empty.');

  setProgress({ stage: 'assistant' });
  await input.runAssist({ ...input.spec, transcript });
  // Failed/cancelled runs already carry their reason in the state.
  // (runAssist rewrites `state.status`; TypeScript can't see that through the callback.)
  if ((state.status as AssistRunStatus) !== 'done' || !state.sentencesReply) return;

  // The page must not see "done" until the clips exist, or it would open a review that cuts them again.
  state.status = 'running';
  const rows = rowsForClipping(state.sentencesReply, transcript);
  if (rows.length === 0) {
    setProgress({ stage: 'failed', error: 'No sentences could be read from the reply.' });
    state.status = 'done';
    state.progress = '';
    input.save(state);
    return;
  }

  state.progress = `Cutting ${rows.length} clips…`;
  setProgress({ stage: 'clipping', total: rows.length });
  let batch = await api.startClipBatch(rows);
  let restarts = 0;
  for (;;) {
    if (batch.status === 'done') break;
    if (batch.status === 'failed') {
      if (restarts >= MAX_CLIP_RESTARTS) break;
      restarts += 1;
      batch = await api.startClipBatch(rows);
      continue;
    }
    if (input.isCancelled()) throw new Error('Cancelled');
    setProgress({ stage: 'clipping', done: batch.done, total: batch.total });
    await api.sleep(POLL_MS);
    batch = await api.getClipBatch();
  }
  if (batch.status === 'done') {
    setProgress({ stage: 'ready', done: batch.total, total: batch.total });
  } else {
    setProgress({ stage: 'failed', done: batch.done, total: batch.total, error: batch.error ?? 'Cutting the clips failed.' });
  }
  state.status = 'done';
  state.progress = '';
  state.updatedAt = Date.now();
  input.save(state);
}
