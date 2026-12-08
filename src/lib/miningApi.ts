import { z } from 'zod';

import { YOUTUBE_MINING_API_BASE } from '../appConfig';
import type { AssistBackend } from './assistRun';
import type { BookGlossSentence } from './bookGlossRun';
import type { CombinedPromptOptions } from './combinedImportPrompt';
import type { GrammarPatternRef } from './grammarLinkReply';
import { miningFetch } from './miningDiagnostics';
import type { WizardTranscriptSeg } from './miningTranscript';

/**
 * Client for the tailnet-only YouTube-mining service
 * (server/youtube-mining in this repo, docs/STATUS.md "YouTube mining"
 * phase). Unlike analysisApi.ts's "never throws, null on failure"
 * contract (an optional enhancement elsewhere in the app), this is the
 * entire feature src/pages/YouTubeMinePage.tsx is actively driving —
 * failures throw with a message the page can show directly.
 */

// import.meta.env is unavailable to vite.config.ts (see appConfig.ts's
// comment on YOUTUBE_MINING_API_BASE), but this module is browser-only.
const API_BASE: string =
  import.meta.env.VITE_YOUTUBE_MINING_API_BASE || YOUTUBE_MINING_API_BASE;

/** Status polls give up after this long. A bare `fetch` on a suspended iOS page can stay pending forever, which freezes the page's retry loop. */
const POLL_TIMEOUT_MS = 15_000;

async function fetchPoll(url: string): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POLL_TIMEOUT_MS);
  try {
    return await miningFetch(url, { signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) throw new Error('The mining service did not respond in time.');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Diagnostic probe of the service's `/health` endpoint (recorded in the
 * mining diagnostics log like every other request). Never throws. Tells a
 * report whether the service is reachable at all when a job poll fails.
 */
export async function probeMiningHealth(): Promise<boolean> {
  try {
    const response = await fetchPoll(`${API_BASE}/health`);
    return response.ok;
  } catch {
    return false;
  }
}

const morphemeTokenSchema = z.object({
  surface: z.string(),
  start: z.number(),
  end: z.number(),
  lemma: z.string(),
  reading: z.string().optional(),
  lemmaReading: z.string().optional(),
  pos: z.string().optional(),
  accentType: z.string().optional(),
});

const sourceInfoSchema = z.object({
  id: z.string(),
  type: z.enum(['youtube', 'podcast']),
  url: z.string(),
  videoId: z.string(),
  title: z.string(),
  channel: z.string().nullable().optional(),
  durationMs: z.number().nullable().optional(),
});

const cueSchema = z.object({
  index: z.number(),
  startMs: z.number(),
  endMs: z.number(),
  japanese: z.string(),
  isAuto: z.boolean(),
  englishGuess: z.string().nullable().optional(),
  lowConfidence: z.boolean().optional(),
  sourceIndexes: z.array(z.number()).nullable().optional(),
});

const transcriptSegmentSchema = z.object({
  text: z.string(),
  startMs: z.number(),
  endMs: z.number(),
  isAuto: z.boolean().optional(),
  lowConfidence: z.boolean().optional(),
});

const translatedRowSchema = z.object({
  index: z.number(),
  japanese: z.string(),
  english: z.string().nullable().optional(),
  startMs: z.number(),
  endMs: z.number(),
});

/**
 * `status` is the coarse lifecycle flag the linear review UI polls;
 * `stage` is the staged wizard's re-runnable pipeline position
 * (docs/mining-wizard-spec.md). `message` is the human-readable progress
 * line (it was sent as `stage` before the wizard rework).
 */
const jobStatusSchema = z.object({
  jobId: z.string(),
  status: z.enum(['pending', 'fetching', 'parsing', 'ready', 'error']),
  stage: z.enum([
    'fetching',
    'transcript',
    'segment',
    'translate',
    'ready',
    'error',
  ]),
  message: z.string(),
  /** Seconds the current `message` has been showing — for the wizard's "N min elapsed" line. */
  elapsedSeconds: z.number().optional().default(0),
  error: z.string().nullable().optional(),
  source: sourceInfoSchema.nullable().optional(),
  transcript: z.array(transcriptSegmentSchema).nullable().optional(),
  /** Where the transcript came from — `auto-caption` is the degraded path
   * (no punctuation, whole-second timestamps) the wizard warns about. */
  transcriptSource: z
    .enum(['asr', 'human-caption', 'auto-caption', 'lyrics'])
    .nullable()
    .optional(),
  cues: z.array(cueSchema).nullable().optional(),
  rows: z.array(translatedRowSchema).nullable().optional(),
});

const clipResponseSchema = z.object({
  sentenceId: z.string(),
  japanese: z.string(),
  reading: z.string().nullable().optional(),
  english: z.string().nullable().optional(),
  startMs: z.number(),
  endMs: z.number(),
  subtitleStartMs: z.number(),
  subtitleEndMs: z.number(),
  adjustedStartMs: z.number(),
  adjustedEndMs: z.number(),
  transcriptStatus: z.enum([
    'unverified',
    'auto-caption',
    'manually-corrected',
    'verified',
  ]),
  tokens: z.array(morphemeTokenSchema).nullable().optional(),
  audio: z.object({
    mimeType: z.literal('audio/mp4'),
    durationMs: z.number(),
  }),
  /** Forced-alignment boundary refinement outcome (absent on older servers). */
  boundaryRefine: z
    .object({
      status: z.enum(['refined', 'unchanged', 'skipped']),
      flags: z.array(z.string()).default([]),
      shiftStartMs: z.number().default(0),
      shiftEndMs: z.number().default(0),
      reason: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
});

const commitResponseSchema = z.object({
  sentences: z.array(
    clipResponseSchema.extend({ audioBase64: z.string() }),
  ),
});

const resegmentedCueSchema = z.object({
  japanese: z.string(),
  startMs: z.number(),
  endMs: z.number(),
  reading: z.string().nullable().optional(),
  tokens: z.array(morphemeTokenSchema).nullable().optional(),
  sourceIndexes: z.array(z.number()),
});

export type MiningSourceInfo = z.infer<typeof sourceInfoSchema>;
export type MiningCue = z.infer<typeof cueSchema>;
export type MiningTranscriptSegment = z.infer<typeof transcriptSegmentSchema>;
export type MiningTranslatedRow = z.infer<typeof translatedRowSchema>;
export type MiningJobStatus = z.infer<typeof jobStatusSchema>;
export type MiningJobStage = MiningJobStatus['stage'];
export type MiningTranscriptSource = NonNullable<MiningJobStatus['transcriptSource']>;
export type MiningClipResult = z.infer<typeof clipResponseSchema>;
export type ResegmentedCue = z.infer<typeof resegmentedCueSchema>;

export interface ResegmentSentenceInput {
  japanese: string;
  startMs: number;
  endMs: number;
}

export interface ClipCueOptions {
  japanese: string;
  english?: string;
  startMs?: number;
  endMs?: number;
  generateKana?: boolean;
}

async function readErrorDetail(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { detail?: unknown };
    if (typeof body.detail === 'string') return body.detail;
  } catch {
    // fall through to the generic message below
  }
  return `${response.status} ${response.statusText}`;
}

export async function createMiningJob(
  url: string,
  options: { title?: string; sourceType?: 'youtube' | 'podcast' } = {},
): Promise<string> {
  const response = await miningFetch(`${API_BASE}/jobs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url,
      title: options.title ?? null,
      sourceType: options.sourceType ?? 'youtube',
    }),
  });
  if (!response.ok) {
    throw new Error(`Failed to start mining job: ${await readErrorDetail(response)}`);
  }
  const data = (await response.json()) as { jobId: string };
  return data.jobId;
}

const podcastEpisodeSchema = z.object({
  title: z.string(),
  url: z.string(),
  publishedAt: z.string().nullable().optional(),
  durationSeconds: z.number().nullable().optional(),
  /** An nhkeasier.com item's furigana-annotated article body — see
   * fetchNhkEasyArticle. A real podcast episode never has this. */
  descriptionHtml: z.string().nullable().optional(),
});

const podcastFeedSchema = z.object({
  title: z.string(),
  episodes: z.array(podcastEpisodeSchema),
});

export type PodcastEpisode = z.infer<typeof podcastEpisodeSchema>;
export type PodcastFeed = z.infer<typeof podcastFeedSchema>;

/**
 * Fetch+parse a podcast's RSS feed (`POST /podcast-feed`) so the wizard can
 * offer an episode picker instead of requiring a raw enclosure/mp3 URL.
 * Server-side because a browser fetch of an arbitrary feed host would hit
 * CORS.
 */
export async function fetchPodcastFeed(url: string): Promise<PodcastFeed> {
  const response = await miningFetch(`${API_BASE}/podcast-feed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  if (!response.ok) {
    throw new Error(`Failed to load podcast feed: ${await readErrorDetail(response)}`);
  }
  return podcastFeedSchema.parse(await response.json());
}

const nhkEasySentenceSchema = z.object({
  japanese: z.string(),
  inlineReading: z.string(),
  audioBase64: z.string().nullable().optional(),
  durationMs: z.number().nullable().optional(),
  tokens: z.array(morphemeTokenSchema).nullable().optional(),
});

const difficultyScoreSchema = z.object({
  commonWordRatio: z.number().nullable().optional(),
  avgSentenceLength: z.number().nullable().optional(),
  moraePerSecond: z.number().nullable().optional(),
  level: z.enum(['beginner', 'intermediate', 'advanced']).nullable().optional(),
});

export type DifficultyScore = z.infer<typeof difficultyScoreSchema>;

const nhkEasyImportResponseSchema = z.object({
  title: z.string(),
  sentences: z.array(nhkEasySentenceSchema),
  audioAligned: z.boolean(),
  difficulty: difficultyScoreSchema.nullable().optional(),
});

export type NhkEasySentence = z.infer<typeof nhkEasySentenceSchema>;
export type NhkEasyImportResult = z.infer<typeof nhkEasyImportResponseSchema>;

/**
 * Turn one nhkeasier.com RSS item (from {@link fetchPodcastFeed} against an
 * nhkeasier.com feed URL — its `descriptionHtml` carries the furigana body
 * `POST /nhk-easy/import` needs) into committable sentences: known-correct
 * text plus, when the narration audio is reachable and forced-alignment
 * lines up well enough to trust, one real audio clip per sentence — never
 * transcribed. `audioAligned: false` in the result means every sentence
 * still came back, just text-only (no audio) that time.
 */
export async function importNhkEasyArticle(
  title: string,
  descriptionHtml: string,
  audioUrl?: string,
): Promise<NhkEasyImportResult> {
  const response = await miningFetch(`${API_BASE}/nhk-easy/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, descriptionHtml, audioUrl: audioUrl ?? null }),
  });
  if (!response.ok) {
    throw new Error(`Failed to import NHK Easy article: ${await readErrorDetail(response)}`);
  }
  return nhkEasyImportResponseSchema.parse(await response.json());
}

const jobSummarySchema = z.object({
  jobId: z.string(),
  url: z.string(),
  title: z.string().nullable().optional(),
  status: z.enum(['pending', 'fetching', 'parsing', 'ready', 'error']),
  stage: z.enum(['fetching', 'transcript', 'segment', 'translate', 'ready', 'error']),
  message: z.string(),
  createdAt: z.number(),
});

export type MiningJobSummary = z.infer<typeof jobSummarySchema>;

/**
 * Every resumable job the service still holds — in memory or checkpointed
 * to disk (`GET /jobs`). The wizard offers these on its idle screen so an
 * import whose transcription was kicked off on one machine can be finished
 * on another.
 */
export async function listMiningJobs(): Promise<MiningJobSummary[]> {
  const response = await fetchPoll(`${API_BASE}/jobs`);
  if (!response.ok) {
    throw new Error(`Failed to list mining jobs: ${await readErrorDetail(response)}`);
  }
  return z.array(jobSummarySchema).parse(await response.json());
}

/** The service answered 404: the job was swept or never existed. Anything
 * else thrown by `getMiningJob` (network failure, 5xx) is transient. */
export class MiningJobGoneError extends Error {}

export async function getMiningJob(jobId: string): Promise<MiningJobStatus> {
  const response = await fetchPoll(`${API_BASE}/jobs/${jobId}`);
  if (response.status === 404) {
    throw new MiningJobGoneError(`Failed to fetch mining job status: ${await readErrorDetail(response)}`);
  }
  if (!response.ok) {
    throw new Error(`Failed to fetch mining job status: ${await readErrorDetail(response)}`);
  }
  return jobStatusSchema.parse(await response.json());
}

export interface MiningSegmentInput {
  text: string;
  startMs: number;
  endMs: number;
  isAuto?: boolean;
  lowConfidence?: boolean;
}

/**
 * Stage the wizard's corrected transcript and (re-)run resegmentation
 * (`POST /jobs/{id}/segment`). `merge`/`split` default to the server's
 * music/punctuation heuristic; pass `merge:false, split:false` to keep the
 * segments exactly as given (syncing the job's cues to the reviewed rows
 * before translate/commit). Returns the full job status with fresh `cues`.
 */
export async function applyJobSegments(
  jobId: string,
  segments: MiningSegmentInput[],
  options: { merge?: boolean; split?: boolean } = {},
): Promise<MiningJobStatus> {
  const response = await miningFetch(`${API_BASE}/jobs/${jobId}/segment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      segments,
      merge: options.merge ?? null,
      split: options.split ?? true,
    }),
  });
  if (!response.ok) {
    throw new Error(`Failed to segment: ${await readErrorDetail(response)}`);
  }
  return jobStatusSchema.parse(await response.json());
}

/**
 * Align the EN subtitle track onto the job's current sentence boundaries
 * (`POST /jobs/{id}/translate`). Returns the job status with `rows`
 * populated. Re-runnable.
 */
export async function translateJob(jobId: string): Promise<MiningJobStatus> {
  const response = await miningFetch(`${API_BASE}/jobs/${jobId}/translate`, {
    method: 'POST',
  });
  if (!response.ok) {
    throw new Error(`Failed to align translations: ${await readErrorDetail(response)}`);
  }
  return jobStatusSchema.parse(await response.json());
}

/**
 * Clip an explicit (startMs, endMs) span straight from the job's source
 * audio (`POST /jobs/{id}/clip`), with the sentence text supplied — no cue
 * index. The wizard's commit stage cuts every reviewed row this way.
 */
export async function clipMiningRange(
  jobId: string,
  options: ClipCueOptions,
): Promise<MiningClipResult> {
  const response = await miningFetch(`${API_BASE}/jobs/${jobId}/clip`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      japanese: options.japanese,
      english: options.english,
      startMs: options.startMs,
      endMs: options.endMs,
      generateKana: options.generateKana ?? true,
    }),
  });
  if (!response.ok) {
    throw new Error(`Failed to clip sentence: ${await readErrorDetail(response)}`);
  }
  return clipResponseSchema.parse(await response.json());
}

export interface CommitRowInput {
  japanese: string;
  english?: string;
  startMs: number;
  endMs: number;
}

/**
 * Default rows per `POST /jobs/{id}/commit` request. ffmpeg runs serially
 * server-side (~0.5 s/row), so a whole long video in one request blows past
 * the tailnet proxy's response timeout and the browser reports a bare
 * "Load failed". Chunking keeps every request short; the server's
 * `commit_job` is incremental (it appends to the job's clip set), so the
 * batches accumulate into the same result a single call would have given.
 */
const COMMIT_CHUNK_SIZE = 30;

/**
 * Clip every reviewed row from the source (`POST /jobs/{id}/commit`), each
 * with its audio inline — the wizard's commit stage, replacing a per-row
 * {@link clipMiningRange} + {@link fetchMiningClipAudio} round trip. Sent in
 * batches of {@link COMMIT_CHUNK_SIZE}; `onProgress` fires after each batch
 * with the running (done, total) count.
 */
export async function commitMiningJob(
  jobId: string,
  rows: CommitRowInput[],
  options: {
    generateKana?: boolean;
    chunkSize?: number;
    onProgress?: (done: number, total: number) => void;
  } = {},
): Promise<{ clip: MiningClipResult; blob: Blob }[]> {
  const chunkSize = Math.max(1, options.chunkSize ?? COMMIT_CHUNK_SIZE);
  const out: { clip: MiningClipResult; blob: Blob }[] = [];
  for (let start = 0; start < rows.length; start += chunkSize) {
    const batch = rows.slice(start, start + chunkSize);
    const response = await miningFetch(`${API_BASE}/jobs/${jobId}/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rows: batch, generateKana: options.generateKana ?? true }),
    });
    if (!response.ok) {
      throw new Error(`Failed to clip sentences: ${await readErrorDetail(response)}`);
    }
    const { sentences } = commitResponseSchema.parse(await response.json());
    for (const { audioBase64, ...clip } of sentences) {
      out.push({ clip, blob: base64ToBlob(audioBase64, clip.audio.mimeType) });
    }
    options.onProgress?.(out.length, rows.length);
  }
  return out;
}

const clipBatchStatusSchema = z.object({
  status: z.enum(['running', 'done', 'failed']),
  total: z.number(),
  done: z.number(),
  error: z.string().nullable().optional(),
  sentences: z.array(clipResponseSchema).nullable().optional(),
});

export type MiningClipBatchStatus = z.infer<typeof clipBatchStatusSchema>;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Run `fn`, retrying transient failures (a phone that slept drops its in-flight fetches). */
async function withRetries<T>(
  fn: () => Promise<T>,
  attempts: number,
  sleep: (ms: number) => Promise<void>,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt < attempts - 1) await sleep(1000 * (attempt + 1));
    }
  }
  throw lastError;
}

export interface ClipBatchOptions {
  generateKana?: boolean;
  /** Fires with the clip-cutting progress, then the audio-download progress. */
  onProgress?: (phase: 'clipping' | 'downloading', done: number, total: number) => void;
  /** Clips downloaded at once. */
  downloadConcurrency?: number;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Clip every reviewed row on the server in the background
 * (`POST /jobs/{id}/clip-batch`), poll until it finishes, then download the
 * clips a few at a time. Unlike {@link commitMiningJob} the cutting does not
 * depend on this page staying awake: a phone that sleeps mid-way only pauses
 * the polling, and running this again with the same rows resumes the server's
 * batch (finished clips are not re-cut). Poll and download failures retry.
 */
export async function clipMiningBatch(
  jobId: string,
  rows: CommitRowInput[],
  options: ClipBatchOptions = {},
): Promise<{ clip: MiningClipResult; blob: Blob }[]> {
  const sleep = options.sleep ?? defaultSleep;
  const pollMs = options.pollIntervalMs ?? 1500;
  const body = JSON.stringify({ rows, generateKana: options.generateKana ?? true });
  const readStatus = async (response: Response): Promise<MiningClipBatchStatus> => {
    if (!response.ok) {
      throw new Error(`Failed to clip sentences: ${await readErrorDetail(response)}`);
    }
    return clipBatchStatusSchema.parse(await response.json());
  };
  const start = () =>
    miningFetch(`${API_BASE}/jobs/${jobId}/clip-batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    }).then(readStatus);

  let status = await withRetries(start, 4, sleep);
  let failedPolls = 0;
  while (status.status === 'running') {
    options.onProgress?.('clipping', status.done, status.total);
    await sleep(pollMs);
    try {
      status = await miningFetch(`${API_BASE}/jobs/${jobId}/clip-batch`).then(readStatus);
      failedPolls = 0;
    } catch (err) {
      // Offline or the phone just woke up: keep waiting, the server is still cutting.
      failedPolls += 1;
      if (failedPolls >= 20) throw err;
      await sleep(pollMs * 2);
    }
  }
  if (status.status === 'failed') {
    // The server batch keeps what it finished; one restart resumes it (e.g. after a transient ffmpeg error).
    status = await withRetries(start, 1, sleep);
    while (status.status === 'running') {
      options.onProgress?.('clipping', status.done, status.total);
      await sleep(pollMs);
      status = await withRetries(
        () => miningFetch(`${API_BASE}/jobs/${jobId}/clip-batch`).then(readStatus),
        4,
        sleep,
      );
    }
    if (status.status === 'failed') {
      throw new Error(`Failed to clip sentences: ${status.error ?? 'unknown error'}`);
    }
  }
  const clips = status.sentences ?? [];
  options.onProgress?.('clipping', clips.length, clips.length);

  const blobs: Blob[] = new Array(clips.length);
  let next = 0;
  let downloaded = 0;
  const worker = async () => {
    while (next < clips.length) {
      const index = next;
      next += 1;
      blobs[index] = await withRetries(
        () => fetchMiningClipAudio(jobId, clips[index]!.sentenceId),
        4,
        sleep,
      );
      downloaded += 1;
      options.onProgress?.('downloading', downloaded, clips.length);
    }
  };
  const concurrency = Math.max(1, Math.min(options.downloadConcurrency ?? 4, clips.length || 1));
  await Promise.all(Array.from({ length: concurrency }, worker));
  return clips.map((clip, index) => ({ clip, blob: blobs[index]! }));
}

export async function fetchMiningClipAudio(
  jobId: string,
  sentenceId: string,
): Promise<Blob> {
  const response = await miningFetch(
    `${API_BASE}/jobs/${jobId}/clips/${sentenceId}/audio`,
  );
  if (!response.ok) {
    throw new Error(`Failed to fetch clip audio: ${await readErrorDetail(response)}`);
  }
  return response.blob();
}

/**
 * An arbitrary span of the job's source audio, cut from the cached
 * download (server/youtube-mining `GET /jobs/{id}/audio?startMs&endMs`).
 * Every staged-wizard panel plays the source through this. Available as
 * soon as the download lands, before resegmentation.
 */
export async function fetchJobAudioRange(
  jobId: string,
  startMs: number,
  endMs: number,
): Promise<Blob> {
  const query = `?startMs=${Math.round(startMs)}&endMs=${Math.round(endMs)}`;
  const response = await miningFetch(`${API_BASE}/jobs/${jobId}/audio${query}`);
  if (!response.ok) {
    throw new Error(`Failed to fetch job audio: ${await readErrorDetail(response)}`);
  }
  return response.blob();
}

const waveformSchema = z.object({
  peaks: z.array(z.tuple([z.number(), z.number()])),
  silenceMidsMs: z.array(z.number()),
});

/** Down-sampled peak envelope + absolute pause midpoints for a span. */
export interface SpanWaveform {
  peaks: { min: number; max: number }[];
  silenceMidsMs: number[];
}

function parseWaveform(payload: unknown): SpanWaveform {
  const { peaks, silenceMidsMs } = waveformSchema.parse(payload);
  return {
    peaks: peaks.map(([min, max]) => ({ min, max })),
    silenceMidsMs,
  };
}

/**
 * The boundary-editor waveform for a reviewed span
 * (`GET /jobs/{id}/waveform?startMs&endMs`). The service decodes the span
 * with ffmpeg and returns only the peak buckets + pause midpoints — the
 * browser used to pull the whole span and `decodeAudioData` it, which
 * fails on iOS Safari for a multi-minute podcast.
 */
export async function fetchJobWaveform(
  jobId: string,
  startMs: number,
  endMs: number,
): Promise<SpanWaveform> {
  const query = `?startMs=${Math.round(startMs)}&endMs=${Math.round(endMs)}`;
  const response = await miningFetch(`${API_BASE}/jobs/${jobId}/waveform${query}`);
  if (!response.ok) {
    throw new Error(`Failed to fetch waveform: ${await readErrorDetail(response)}`);
  }
  return parseWaveform(await response.json());
}

/**
 * Re-segment an already-imported source's sentences without re-downloading
 * (server/youtube-mining `POST /resegment`, stateless). `merge`/`split`
 * default true — full resegmentation for drama transcripts; pass both false
 * for annotate-only (lyrics / manual mode, where sentence-final punctuation
 * isn't a reliable boundary). Returns the new cues with kana readings +
 * morpheme tokens and, per cue, which input indexes fed it.
 */
export async function resegmentSentences(
  sentences: ResegmentSentenceInput[],
  options: { merge?: boolean; split?: boolean; generateKana?: boolean } = {},
): Promise<ResegmentedCue[]> {
  const response = await miningFetch(`${API_BASE}/resegment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sentences,
      merge: options.merge ?? true,
      split: options.split ?? true,
      generateKana: options.generateKana ?? true,
    }),
  });
  if (!response.ok) {
    throw new Error(`Failed to re-segment: ${await readErrorDetail(response)}`);
  }
  return z.array(resegmentedCueSchema).parse(await response.json());
}

/**
 * Rough beginner/intermediate/advanced screening readout on the wizard's
 * current Transcript-stage text (server/youtube-mining `POST /difficulty`,
 * stateless — no job, works on hand-edited text the reviewer hasn't saved
 * anywhere yet). See docs/ROADMAP.md, "Podcast mining" item 5.
 */
export async function fetchTranscriptDifficulty(
  segments: { text: string; startMs: number; endMs: number; isAuto?: boolean; lowConfidence?: boolean }[],
): Promise<DifficultyScore> {
  const response = await miningFetch(`${API_BASE}/difficulty`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ segments }),
  });
  if (!response.ok) {
    throw new Error(`Failed to score difficulty: ${await readErrorDetail(response)}`);
  }
  return difficultyScoreSchema.parse(await response.json());
}

const reclipResponseSchema = z.object({
  clips: z.array(
    z.object({
      audioBase64: z.string(),
      mimeType: z.literal('audio/mp4'),
      durationMs: z.number(),
    }),
  ),
});

export function base64ToBlob(base64: string, type: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type });
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

/**
 * Re-cut reference audio onto new sentence boundaries after re-segmentation
 * (server/youtube-mining `POST /reclip`, stateless). `parentClips` are the
 * old per-fragment clips a run of new sentences descends from, in
 * video-timeline order; `cuts` are ms ranges over their concatenation.
 * Returns one m4a Blob per cut, in order. `trimSilence` tightens each cut to
 * its spoken span — for clips whose source cue timings overshoot the speech.
 */
export async function reclipResegmentedAudio(
  parentClips: Blob[],
  cuts: { startMs: number; endMs: number }[],
  options: { trimSilence?: boolean } = {},
): Promise<{ blob: Blob; durationMs: number }[]> {
  const clipsBase64 = await Promise.all(parentClips.map(blobToBase64));
  const response = await miningFetch(`${API_BASE}/reclip`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clipsBase64, cuts, trimSilence: options.trimSilence ?? false }),
  });
  if (!response.ok) {
    throw new Error(`Failed to re-cut audio: ${await readErrorDetail(response)}`);
  }
  const { clips } = reclipResponseSchema.parse(await response.json());
  return clips.map((clip) => ({
    blob: base64ToBlob(clip.audioBase64, clip.mimeType),
    durationMs: clip.durationMs,
  }));
}

/**
 * Cut absolute (startMs, endMs) spans straight out of a video's cached
 * source audio (server/youtube-mining `POST /source-audio/clip`). The
 * service downloads + caches the source on first use, so the first call for
 * a given video is slow. Preferred over {@link reclipResegmentedAudio} for
 * re-segmentation when the book still has a reachable `sourceUrl` — it cuts
 * from the pristine original rather than concatenating lossy fragment clips.
 * Returns one m4a Blob per cut, in order.
 */
export async function clipFromSource(
  url: string,
  cuts: { startMs: number; endMs: number }[],
): Promise<{ blob: Blob; durationMs: number }[]> {
  const response = await miningFetch(`${API_BASE}/source-audio/clip`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url, cuts }),
  });
  if (!response.ok) {
    throw new Error(`Failed to clip from source: ${await readErrorDetail(response)}`);
  }
  const { clips } = reclipResponseSchema.parse(await response.json());
  return clips.map((clip) => ({
    blob: base64ToBlob(clip.audioBase64, clip.mimeType),
    durationMs: clip.durationMs,
  }));
}

/**
 * Stream one (startMs, endMs) span of a video's cached source audio
 * (server/youtube-mining `POST /source-audio/range`) — for the re-segment
 * page's boundary waveform. Like {@link clipFromSource} but a single
 * streamed m4a rather than base64, so it's cheap enough to pull a whole
 * multi-minute span. The service downloads + caches the source on first
 * use (slow first call per video).
 */
export async function fetchSourceAudioRange(
  url: string,
  startMs: number,
  endMs: number,
): Promise<Blob> {
  const response = await miningFetch(`${API_BASE}/source-audio/range`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url,
      startMs: Math.round(startMs),
      endMs: Math.round(endMs),
    }),
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch source audio: ${await readErrorDetail(response)}`);
  }
  return response.blob();
}

/**
 * The boundary-editor waveform for one span of a video's cached source
 * audio (`POST /source-audio/waveform`) — the re-segment page's
 * equivalent of {@link fetchJobWaveform}.
 */
export async function fetchSourceWaveform(
  url: string,
  startMs: number,
  endMs: number,
): Promise<SpanWaveform> {
  const response = await miningFetch(`${API_BASE}/source-audio/waveform`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url,
      startMs: Math.round(startMs),
      endMs: Math.round(endMs),
    }),
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch source waveform: ${await readErrorDetail(response)}`);
  }
  return parseWaveform(await response.json());
}

/** Best-effort cleanup — the server also sweeps abandoned jobs on a timer. */
export async function deleteMiningJob(jobId: string): Promise<void> {
  try {
    await miningFetch(`${API_BASE}/jobs/${jobId}`, { method: 'DELETE' });
  } catch {
    // best-effort only
  }
}

const ASSIST_POLL_MS = 2000;
const ASSIST_MAX_WAIT_MS = 15 * 60 * 1000;

const assistStatusSchema = z.object({
  status: z.enum(['queued', 'running', 'done', 'error']),
  backend: z.string().nullable().optional(),
  reply: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
  startedAt: z.number().nullable().optional(),
  timeoutSeconds: z.number().nullable().optional(),
  attempts: z
    .array(z.object({ backend: z.string(), outcome: z.string(), detail: z.string().nullable().optional(), seconds: z.number() }))
    .default([]),
});

/**
 * Run `prompt` through the server's local LLM CLIs (`POST /assist`: Codex,
 * then Claude) and resolve with the reply text. Single attempt — retry policy
 * belongs to the caller. Throws with the server's reason on failure.
 */
export async function runAssist(
  prompt: string,
  options: { isCancelled?: () => boolean; backend?: AssistBackend; label?: string } = {},
): Promise<{ reply: string; backend: string | null }> {
  const created = await miningFetch(`${API_BASE}/assist`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, ...(options.backend ? { backend: options.backend } : {}), ...(options.label ? { label: options.label } : {}) }),
  });
  if (!created.ok) {
    throw new Error(`Failed to start assistant: ${await readErrorDetail(created)}`);
  }
  const { assistId } = z.object({ assistId: z.string() }).parse(await created.json());
  const startedAt = Date.now();
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, ASSIST_POLL_MS));
    if (options.isCancelled?.()) throw new Error('Cancelled');
    if (Date.now() - startedAt > ASSIST_MAX_WAIT_MS) throw new Error('Assistant timed out');
    const response = await fetchPoll(`${API_BASE}/assist/${assistId}`);
    if (!response.ok) {
      throw new Error(`Assistant status check failed: ${await readErrorDetail(response)}`);
    }
    const status = assistStatusSchema.parse(await response.json());
    if (status.status === 'error') throw new Error(status.error ?? 'Assistant failed');
    if (status.status === 'done') {
      return { reply: status.reply ?? '', backend: status.backend ?? null };
    }
  }
}

const assistRunSchema = z.object({
  status: z.enum(['running', 'done', 'failed', 'cancelled', 'interrupted']),
  phase: z.enum(['sentences', 'extras']).nullable().optional(),
  progress: z.string().default(''),
  failure: z.string().nullable().optional(),
  segmentsDone: z.number().default(0),
  segmentsTotal: z.number().default(0),
  sentencesReply: z.string().nullable().optional(),
  extras: z
    .object({
      sentences: z.string(),
      pack: z.string(),
      structure: z.string(),
      comprehension: z.string(),
      particles: z.string(),
    })
    .nullable()
    .optional(),
  extraReplies: z.record(z.string(), z.string()).nullable().optional(),
  /** Minimal ASR fixes the run's correction pass applied to the transcript (audit trail). */
  corrections: z
    .array(
      z.object({
        seg: z.number(),
        startMs: z.number(),
        original: z.string(),
        replacement: z.string(),
        reason: z.string().default(''),
        confidence: z.enum(['high', 'med', 'low']).default('med'),
      }),
    )
    .optional(),
  selection: z.record(z.string(), z.array(z.number())).nullable().optional(),
  sentenceCount: z.number().nullable().optional(),
  bookSentences: z.array(z.object({ handle: z.number(), japanese: z.string(), translation: z.string().default('') })).nullable().optional(),
  live: z
    .object({ backend: z.string().nullable(), startedAt: z.number().nullable(), timeoutSeconds: z.number().nullable() })
    .nullable()
    .optional(),
  log: z.array(z.object({ at: z.number(), text: z.string() })).default([]),
  /** Autopilot runs: the unattended steps around the assistant (waiting → assistant → clipping → ready). */
  autopilot: z
    .object({
      stage: z.enum(['waiting', 'assistant', 'clipping', 'ready', 'failed']),
      done: z.number().default(0),
      total: z.number().default(0),
      error: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  updatedAt: z.number().default(0),
});

export type AssistRunStatus = z.infer<typeof assistRunSchema>;

/**
 * Start (or resume) the whole segment+translate+extras assistant run for a
 * mining job on the box (`POST /assist-runs`). It keeps going with the page
 * closed; poll {@link getAssistRun}. `runId` is the mining job id.
 */
export async function startAssistRun(input: {
  runId: string;
  /** Omitted for an autopilot run: the box reads the transcript from the job once it is ready. */
  transcript?: WizardTranscriptSeg[];
  options: CombinedPromptOptions;
  backend?: AssistBackend;
  concurrency?: number;
  /** Run unattended: wait for the download, run the assistant, then cut every clip. */
  autopilot?: boolean;
}): Promise<AssistRunStatus> {
  const response = await miningFetch(`${API_BASE}/assist-runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(`Failed to start assistant: ${await readErrorDetail(response)}`);
  return assistRunSchema.parse(await response.json());
}

/** Start (or resume) an extras run over an existing book's sentences (`POST /assist-runs`, book mode). */
export async function startBookExtrasRun(input: {
  runId: string;
  sentences: { handle: number; japanese: string; translation: string }[];
  selection: Record<string, number[]>;
  /** The learner's linkable grammar patterns; only read when `selection` asks for the grammar extra. */
  grammarPatterns?: GrammarPatternRef[];
  backend?: AssistBackend;
  concurrency?: number;
}): Promise<AssistRunStatus> {
  const response = await miningFetch(`${API_BASE}/assist-runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(`Failed to start assistant: ${await readErrorDetail(response)}`);
  return assistRunSchema.parse(await response.json());
}

/** Start (or resume) a word-gloss run over an existing book's sentences (`POST /assist-runs`, gloss mode). */
export async function startBookGlossRun(input: {
  runId: string;
  glossSentences: BookGlossSentence[];
  concurrency?: number;
}): Promise<AssistRunStatus> {
  const response = await miningFetch(`${API_BASE}/assist-runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error(`Failed to start assistant: ${await readErrorDetail(response)}`);
  return assistRunSchema.parse(await response.json());
}

/** The run's current state, or null when this job has no run (404). */
export async function getAssistRun(runId: string): Promise<AssistRunStatus | null> {
  const response = await fetchPoll(`${API_BASE}/assist-runs/${encodeURIComponent(runId)}`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Assistant status check failed: ${await readErrorDetail(response)}`);
  return assistRunSchema.parse(await response.json());
}

export async function cancelAssistRun(runId: string): Promise<void> {
  await miningFetch(`${API_BASE}/assist-runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' });
}

/** Forget a run's saved parts (best effort) — used once its result is imported or the user starts over. */
export async function deleteAssistRun(runId: string): Promise<void> {
  try {
    await miningFetch(`${API_BASE}/assist-runs/${encodeURIComponent(runId)}`, { method: 'DELETE' });
  } catch {
    // best-effort only
  }
}
