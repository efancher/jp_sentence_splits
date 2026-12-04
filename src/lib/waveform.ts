/**
 * Ported from
 * ~/projects/shadowing/web/src/{analysis/audio.ts,analysis/waveform.ts,services/media.ts,services/analysis.ts}.
 * Amplitude-only subset landed in Phase 8.3; the pitch-bucket functions
 * (pitchFramesToBucketSemitones, pitchBucketsToRuns,
 * emptyLivePitchBuckets) landed in Phase 8.4a; the alignment helpers
 * (energyEnvelope, detectOnsetSeconds, crossCorrelateOffset,
 * analyzeAlignment — the last a simplified, uncached
 * AnalysisService.analyzeAlignment) landed in Phase 8.4b.
 */

import type { TimeRangeMs } from './recording';

export const ANALYSIS_SAMPLE_RATE = 16_000;
export const LIVE_WAVEFORM_BUCKETS = 240;
/** Below this live magnitude we treat the signal as noise and stop chasing gain. */
export const LIVE_AMP_NOISE_FLOOR = 0.02;
/** Ceiling on the adaptive live-waveform gain. */
export const LIVE_AMP_MAX_GAIN = 8;
/** YIN frame size for live pitch (matches offline extractPitch). */
export const LIVE_PITCH_FRAME_SAMPLES = 1024;
export const LIVE_PITCH_DISPLAY_MIN_SEMITONES = -8;
export const LIVE_PITCH_DISPLAY_MAX_SEMITONES = 8;
/** Narrowest ± window the live chart will zoom to, so a near-flat reference isn't blown up into noise. */
export const LIVE_PITCH_DISPLAY_MIN_HALF_SPAN_SEMITONES = 3.5;

/**
 * Raw (unnormalized) live chart: pitch is plotted as semitones above this fixed Hz, a log-Hz axis with no
 * per-speaker centring, so both voices sit at their true height.
 */
export const RAW_PITCH_REF_HZ = 100;
/** Fewest semitones the raw chart's vertical axis will span, so a near-flat contour isn't blown up. */
const RAW_PITCH_MIN_SPAN_SEMITONES = 8;
/** Padding added above and below the voiced extent on the raw chart. */
const RAW_PITCH_PAD_SEMITONES = 1.5;
const RAW_PITCH_TICKS_HZ = [60, 70, 80, 90, 100, 120, 140, 160, 180, 200, 250, 300, 350, 400, 500];

export function hzToAbsoluteSemitones(hz: number, refHz: number = RAW_PITCH_REF_HZ): number {
  return 12 * Math.log2(hz / refHz);
}

/** Axis [min, max] (in `hzToAbsoluteSemitones` units) covering every given bucket value, padded and with a minimum span. */
export function rawPitchRange(...series: ReadonlyArray<ReadonlyArray<number | null>>): { min: number; max: number } {
  let min = Infinity;
  let max = -Infinity;
  for (const values of series) {
    for (const value of values) {
      if (value === null) continue;
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
  }
  if (min > max) return { min: -4, max: 12 };
  min -= RAW_PITCH_PAD_SEMITONES;
  max += RAW_PITCH_PAD_SEMITONES;
  const short = RAW_PITCH_MIN_SPAN_SEMITONES - (max - min);
  if (short > 0) {
    min -= short / 2;
    max += short / 2;
  }
  return { min, max };
}

/** Round Hz gridlines inside the range, thinned to at most `maxTicks`. */
export function rawPitchTicks(min: number, max: number, maxTicks = 6): Array<{ hz: number; semitones: number }> {
  const inRange = RAW_PITCH_TICKS_HZ.map((hz) => ({ hz, semitones: hzToAbsoluteSemitones(hz) })).filter(
    (tick) => tick.semitones >= min && tick.semitones <= max,
  );
  const step = Math.ceil(inRange.length / maxTicks);
  return step > 1 ? inRange.filter((_, index) => index % step === 0) : inRange;
}

/** Vertical position of a value in `pitchBucketsToRuns`'s plot area. */
export function pitchValueY(value: number, height: number, min: number, max: number): number {
  const span = Math.max(0.001, max - min);
  return height - ((Math.min(max, Math.max(min, value)) - min) / span) * (height - 12) - 6;
}

/**
 * ± semitone window for the live pitch chart. A fixed ±8 drew a real 3–4 st
 * accent step (measured from a captured shadow loop) as an almost-flat line;
 * fit the window to the reference contour instead (shared by both lines, so
 * the learner's smaller or larger swing still reads true against the native).
 */
export function livePitchDisplayHalfSpan(reference: ReadonlyArray<number | null>): number {
  let peak = 0;
  for (const value of reference) if (value !== null) peak = Math.max(peak, Math.abs(value));
  return Math.min(
    LIVE_PITCH_DISPLAY_MAX_SEMITONES,
    Math.max(LIVE_PITCH_DISPLAY_MIN_HALF_SPAN_SEMITONES, peak * 1.25),
  );
}
/**
 * Approximate headphone/AirPods output delay so the live pen tracks what
 * you hear, not the earlier media clock.
 */
export const SHADOW_OUTPUT_LATENCY_SECONDS = 0.18;
/** Wired (USB / analog) monitoring: a few tens of ms rather than Bluetooth's 150-300. */
export const SHADOW_WIRED_OUTPUT_LATENCY_SECONDS = 0.05;

const BLUETOOTH_LABEL = /airpods|bluetooth|buds|beats|\bwh-|\bwf-|headset hands-?free|hfp/i;

/**
 * Best default output delay when the browser reports none: the mic's device label is the one hint Safari gives
 * about the audio path (a USB mic with headphones plugged into it is wired; AirPods / Bluetooth headsets are not).
 * Unknown labels keep the Bluetooth-sized guess.
 */
export function defaultOutputLatencySeconds(inputLabel: string | undefined): number {
  if (!inputLabel) return SHADOW_OUTPUT_LATENCY_SECONDS;
  return BLUETOOTH_LABEL.test(inputLabel) ? SHADOW_OUTPUT_LATENCY_SECONDS : SHADOW_WIRED_OUTPUT_LATENCY_SECONDS;
}

/**
 * Output delay the browser reports for the audio context (Chrome/Firefox include Bluetooth); Safari reports
 * none, so callers fall back to SHADOW_OUTPUT_LATENCY_SECONDS. Clamped so a bogus value can't wreck the chart.
 */
export function reportedOutputLatencySeconds(context: { outputLatency?: number; baseLatency?: number } | undefined): number | null {
  const total = (context?.outputLatency ?? 0) + (context?.baseLatency ?? 0);
  return Number.isFinite(total) && total >= 0.01 && total <= 0.6 ? total : null;
}

/**
 * Smooths a media element's `currentTime`, which advances in coarse, uneven steps (worse in Safari), by
 * extrapolating with the wall clock between updates and pulling gently toward each reported value. Large
 * jumps (a loop wrap or seek) snap straight through. Pure: feed it (reported seconds, wall ms, playback rate).
 */
export class MediaClockSmoother {
  private estimate: number | null = null;
  private lastWallMs = 0;

  update(reported: number, wallMs: number, rate = 1): number {
    if (this.estimate === null) {
      this.estimate = reported;
    } else {
      const predicted = this.estimate + Math.max(0, wallMs - this.lastWallMs) / 1000 * rate;
      const error = reported - predicted;
      this.estimate = Math.abs(error) > 0.3 ? reported : predicted + error * 0.2;
    }
    this.lastWallMs = wallMs;
    return this.estimate;
  }

  reset(): void {
    this.estimate = null;
  }
}

export interface CanonicalAudio {
  sampleRate: number;
  samples: Float32Array;
  durationSeconds: number;
}

/** Restricts canonical audio to a sub-range in milliseconds (Phase 8.2's practice-target isolation). */
export function sliceCanonicalAudio(
  audio: CanonicalAudio,
  range: { startMs: number; endMs: number },
): CanonicalAudio {
  const startIndex = Math.max(0, Math.round((range.startMs / 1000) * audio.sampleRate));
  const endIndex = Math.min(
    audio.samples.length,
    Math.round((range.endMs / 1000) * audio.sampleRate),
  );
  const samples = audio.samples.slice(startIndex, Math.max(startIndex, endIndex));
  return { sampleRate: audio.sampleRate, samples, durationSeconds: samples.length / audio.sampleRate };
}

export interface WavePeak {
  min: number;
  max: number;
}

export async function decodeAudioBuffer(blob: Blob): Promise<AudioBuffer> {
  const context = new AudioContext();
  try {
    const data = await blob.arrayBuffer();
    return await context.decodeAudioData(data.slice(0));
  } finally {
    await context.close().catch(() => undefined);
  }
}

export function canonicalizeAudioBuffer(
  buffer: AudioBuffer,
  targetRate = ANALYSIS_SAMPLE_RATE,
): CanonicalAudio {
  const mono = new Float32Array(buffer.length);
  for (let i = 0; i < buffer.length; i += 1) {
    let sum = 0;
    for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
      sum += buffer.getChannelData(channel)[i] ?? 0;
    }
    mono[i] = sum / buffer.numberOfChannels;
  }
  if (buffer.sampleRate === targetRate) {
    return { sampleRate: targetRate, samples: mono, durationSeconds: mono.length / targetRate };
  }
  const ratio = targetRate / buffer.sampleRate;
  const length = Math.max(1, Math.round(mono.length * ratio));
  const resampled = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const sourceIndex = i / ratio;
    const left = Math.floor(sourceIndex);
    const right = Math.min(mono.length - 1, left + 1);
    const frac = sourceIndex - left;
    resampled[i] = (mono[left] ?? 0) * (1 - frac) + (mono[right] ?? 0) * frac;
  }
  return { sampleRate: targetRate, samples: resampled, durationSeconds: length / targetRate };
}

export function computePeaks(samples: Float32Array, buckets = 400): WavePeak[] {
  const peaks: WavePeak[] = [];
  const bucketSize = Math.max(1, Math.floor(samples.length / buckets));
  for (let i = 0; i < buckets; i += 1) {
    const start = i * bucketSize;
    const end = Math.min(samples.length, start + bucketSize);
    let min = 0;
    let max = 0;
    for (let j = start; j < end; j += 1) {
      const value = samples[j] ?? 0;
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
    peaks.push({ min, max });
  }
  return peaks;
}

export function emptyLivePeaks(buckets: number): WavePeak[] {
  return Array.from({ length: buckets }, () => ({ min: 0, max: 0 }));
}

/** Largest absolute excursion across a set of peak buckets. */
export function peakMagnitude(peaks: WavePeak[]): number {
  let magnitude = 0;
  for (const peak of peaks) {
    magnitude = Math.max(magnitude, Math.abs(peak.min), Math.abs(peak.max));
  }
  return magnitude;
}

/**
 * Gentle auto-gain for the live shadow waveform: pulls a quiet take toward
 * the reference clip's peak magnitude along a square-root curve, so a
 * much quieter recording is lifted but still reads visibly smaller (the
 * "you were quiet" cue is kept, just not punishing). Never attenuates
 * (min 1) and never exceeds LIVE_AMP_MAX_GAIN. Recompute as the running
 * live magnitude grows so earlier buckets stay consistent with later ones.
 */
export function gentleLiveGain(liveMagnitude: number, referenceMagnitude: number): number {
  if (referenceMagnitude <= 0) return 1;
  const ratio = referenceMagnitude / Math.max(liveMagnitude, LIVE_AMP_NOISE_FLOOR);
  return Math.min(LIVE_AMP_MAX_GAIN, Math.max(1, Math.sqrt(ratio)));
}

/** Render raw per-bucket live amplitudes as a symmetric peak envelope at the given gain. */
export function livePeaksFromAmplitudes(amplitudes: Array<number>, gain: number): WavePeak[] {
  return amplitudes.map((amplitude) => {
    const value = Math.min(1, Math.abs(amplitude) * gain);
    return { min: -value, max: value };
  });
}

export function peaksToPolyline(
  peaks: WavePeak[],
  width: number,
  height: number,
  upToIndex?: number,
): string {
  if (peaks.length === 0) return '';
  const mid = height / 2;
  const last = Math.min(peaks.length - 1, upToIndex ?? peaks.length - 1);
  if (last < 0) return '';
  const points: string[] = [];
  for (let index = 0; index <= last; index += 1) {
    const peak = peaks[index];
    if (!peak) continue;
    const x = (index / Math.max(1, peaks.length - 1)) * width;
    const yMax = mid - peak.max * mid;
    points.push(`${x},${yMax}`);
  }
  return points.join(' ');
}

export function emptyLivePitchBuckets(buckets: number): Array<number | null> {
  return Array.from({ length: buckets }, () => null);
}

export function pitchFramesToBucketSemitones(
  frames: Array<{ timeSeconds: number; voiced: boolean; relativeSemitones: number | null; hz?: number | null }>,
  durationSeconds: number,
  buckets: number,
  /** When set, plot absolute pitch (semitones above this Hz) instead of semitones from the speaker's own median. */
  absoluteRefHz?: number,
): Array<number | null> {
  const sums = new Float64Array(buckets);
  const counts = new Uint16Array(buckets);
  const safeDuration = Math.max(0.001, durationSeconds);
  for (const frame of frames) {
    const value =
      absoluteRefHz === undefined
        ? frame.relativeSemitones
        : frame.hz && frame.hz > 0
          ? hzToAbsoluteSemitones(frame.hz, absoluteRefHz)
          : null;
    if (!frame.voiced || value === null) continue;
    const index = Math.min(
      buckets - 1,
      Math.max(0, Math.floor((frame.timeSeconds / safeDuration) * buckets)),
    );
    sums[index] += value;
    counts[index] += 1;
  }
  return Array.from({ length: buckets }, (_, index) =>
    (counts[index] ?? 0) > 0 ? sums[index]! / counts[index]! : null,
  );
}

export function pitchBucketsToRuns(
  values: Array<number | null>,
  width: number,
  height: number,
  min: number,
  max: number,
  upToIndex?: number,
): string[] {
  if (values.length === 0) return [];
  const last = Math.min(values.length - 1, upToIndex ?? values.length - 1);
  const runs: string[] = [];
  let current: string[] = [];
  const flush = () => {
    // A lone voiced bucket becomes a near-zero-length segment so a round line cap draws a dot.
    if (current.length === 1) {
      const [px, py] = current[0]!.split(',');
      current.push(`${Number(px) + 0.01},${py}`);
    }
    if (current.length > 0) runs.push(current.join(' '));
    current = [];
  };
  for (let index = 0; index <= last; index += 1) {
    const value = values[index];
    if (value === null || value === undefined) {
      flush();
      continue;
    }
    const x = (index / Math.max(1, values.length - 1)) * width;
    // Pin an out-of-range reading to the chart edge rather than drawing it off-screen, where it just vanishes.
    const y = pitchValueY(value, height, min, max);
    current.push(`${x},${y}`);
  }
  flush();
  return runs;
}

export function energyEnvelope(samples: Float32Array, windowSize = 256): Float32Array {
  const envelope = new Float32Array(Math.ceil(samples.length / windowSize));
  for (let i = 0; i < envelope.length; i += 1) {
    let sum = 0;
    const start = i * windowSize;
    const end = Math.min(samples.length, start + windowSize);
    for (let j = start; j < end; j += 1) {
      const value = samples[j] ?? 0;
      sum += value * value;
    }
    envelope[i] = Math.sqrt(sum / Math.max(1, end - start));
  }
  return envelope;
}

export interface SilenceSpan {
  startSeconds: number;
  endSeconds: number;
  /** Midpoint — the natural place to put a sentence boundary. */
  midSeconds: number;
}

/**
 * Approximate ffmpeg's `silencedetect`: runs of the energy envelope that
 * sit below `thresholdRatio` of the envelope's own peak for at least
 * `minSilenceSeconds`. Used to snap re-segmentation boundaries onto real
 * pauses instead of the char-proportional guess. Pure — operates on
 * canonicalized samples, no Web Audio.
 */
export function detectSilences(
  samples: Float32Array,
  sampleRate: number,
  {
    thresholdRatio = 0.08,
    minSilenceSeconds = 0.12,
    windowSize = 256,
  }: { thresholdRatio?: number; minSilenceSeconds?: number; windowSize?: number } = {},
): SilenceSpan[] {
  const envelope = energyEnvelope(samples, windowSize);
  if (envelope.length === 0) return [];
  let peak = 0;
  for (const value of envelope) peak = Math.max(peak, value);
  if (peak <= 0) {
    return [
      {
        startSeconds: 0,
        endSeconds: samples.length / sampleRate,
        midSeconds: samples.length / sampleRate / 2,
      },
    ];
  }
  const threshold = peak * thresholdRatio;
  const secondsPerWindow = windowSize / sampleRate;
  const minWindows = Math.max(1, Math.round(minSilenceSeconds / secondsPerWindow));

  const spans: SilenceSpan[] = [];
  let runStart = -1;
  const closeRun = (endExclusive: number) => {
    if (runStart < 0) return;
    if (endExclusive - runStart >= minWindows) {
      const startSeconds = runStart * secondsPerWindow;
      const endSeconds = endExclusive * secondsPerWindow;
      spans.push({ startSeconds, endSeconds, midSeconds: (startSeconds + endSeconds) / 2 });
    }
    runStart = -1;
  };
  for (let i = 0; i < envelope.length; i += 1) {
    if ((envelope[i] ?? 0) <= threshold) {
      if (runStart < 0) runStart = i;
    } else {
      closeRun(i);
    }
  }
  closeRun(envelope.length);
  return spans;
}

/**
 * Sample range with leading and trailing near-silence removed, keeping a
 * small margin so the first/last syllable isn't clipped. Used to make the
 * reference and learner *display* waveforms fill the same width so their
 * shapes line up — a learner take usually has a big gap between tapping
 * "record" and the first word, and dead air on either side isn't a
 * meaningful part of the comparison. Returns the whole clip when it's
 * silent or too short to trim. Alignment math (onset, offset, duration
 * ratio) still runs on the untrimmed samples.
 */
export function trimmedSampleRange(
  samples: Float32Array,
  sampleRate: number,
  {
    thresholdRatio = 0.08,
    marginSeconds = 0.05,
    windowSize = 256,
  }: { thresholdRatio?: number; marginSeconds?: number; windowSize?: number } = {},
): { start: number; end: number } {
  const full = { start: 0, end: samples.length };
  const envelope = energyEnvelope(samples, windowSize);
  if (envelope.length === 0) return full;
  let peak = 0;
  for (const value of envelope) peak = Math.max(peak, value);
  if (peak <= 0) return full;
  const threshold = peak * thresholdRatio;
  let firstLoud = -1;
  let lastLoud = -1;
  for (let i = 0; i < envelope.length; i += 1) {
    if ((envelope[i] ?? 0) >= threshold) {
      if (firstLoud < 0) firstLoud = i;
      lastLoud = i;
    }
  }
  if (firstLoud < 0) return full;
  const margin = Math.round((marginSeconds * sampleRate) / windowSize);
  const start = Math.max(0, (firstLoud - margin) * windowSize);
  const end = Math.min(samples.length, (lastLoud + 1 + margin) * windowSize);
  return start < end ? { start, end } : full;
}

export function detectOnsetSeconds(
  samples: Float32Array,
  sampleRate: number,
  thresholdRatio = 0.15,
): number {
  const envelope = energyEnvelope(samples);
  let peak = 0;
  for (const value of envelope) peak = Math.max(peak, value);
  const threshold = peak * thresholdRatio;
  const windowSize = 256;
  for (let i = 0; i < envelope.length; i += 1) {
    if ((envelope[i] ?? 0) >= threshold) return (i * windowSize) / sampleRate;
  }
  return 0;
}

export function crossCorrelateOffset(
  reference: Float32Array,
  learner: Float32Array,
  windowSize = 256,
): number {
  const refEnv = energyEnvelope(reference, windowSize);
  const learnEnv = energyEnvelope(learner, windowSize);
  const maxLag = Math.min(80, Math.floor(refEnv.length / 2));
  let bestLag = 0;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (let lag = -maxLag; lag <= maxLag; lag += 1) {
    let score = 0;
    let count = 0;
    for (let i = 0; i < refEnv.length; i += 1) {
      const j = i + lag;
      if (j < 0 || j >= learnEnv.length) continue;
      score += (refEnv[i] ?? 0) * (learnEnv[j] ?? 0);
      count += 1;
    }
    if (count === 0) continue;
    const normalized = score / count;
    if (normalized > bestScore) {
      bestScore = normalized;
      bestLag = lag;
    }
  }
  return bestLag * windowSize;
}

export type ConfidenceLevel = 'high' | 'medium' | 'low';
export type AlignmentMode = 'original' | 'onset-aligned' | 'time-normalized';

export interface AlignmentResult {
  mode: AlignmentMode;
  offsetSeconds: number;
  durationRatio: number;
  confidence: ConfidenceLevel;
  referencePeaks: WavePeak[];
  learnerPeaks: WavePeak[];
}

/**
 * Compares a saved attempt against the reference clip: onset detection +
 * cross-correlation to estimate timing offset, plus duration ratio. No
 * caching layer (unlike the source's `AnalysisService`, which persisted
 * results to a `derivedAnalyses` table this app doesn't have) — clips are
 * short enough to just recompute on demand.
 */
export async function analyzeAlignment(
  referenceBlob: Blob,
  learnerBlob: Blob,
  mode: AlignmentMode,
  referenceRange?: TimeRangeMs,
  /** Rate the learner played the reference at while shadowing (e.g. 0.5). Scales the expected duration so a deliberately slowed practice pass doesn't read as "too slow". Defaults to 1 (native speed). */
  referencePlaybackRate = 1,
): Promise<AlignmentResult> {
  const [referenceBuffer, learnerBuffer] = await Promise.all([
    decodeAudioBuffer(referenceBlob),
    decodeAudioBuffer(learnerBlob),
  ]);
  const referenceFull = canonicalizeAudioBuffer(referenceBuffer);
  const reference = referenceRange ? sliceCanonicalAudio(referenceFull, referenceRange) : referenceFull;
  const learner = canonicalizeAudioBuffer(learnerBuffer);
  const referenceOnset = detectOnsetSeconds(reference.samples, reference.sampleRate);
  const learnerOnset = detectOnsetSeconds(learner.samples, learner.sampleRate);
  let offsetSeconds = 0;
  let confidence: ConfidenceLevel = 'medium';
  if (mode === 'onset-aligned') {
    offsetSeconds = referenceOnset - learnerOnset;
    confidence = 'medium';
  } else if (mode === 'time-normalized') {
    offsetSeconds = 0;
    confidence = 'low';
  } else {
    const sampleOffset = crossCorrelateOffset(reference.samples, learner.samples);
    offsetSeconds = sampleOffset / reference.sampleRate;
    confidence = 'medium';
  }
  const expectedDurationSeconds = reference.durationSeconds / referencePlaybackRate;
  // Peaks are display-only: trim the dead air off each clip independently so
  // the two waveforms fill the same width and can be compared by shape.
  const referenceTrim = trimmedSampleRange(reference.samples, reference.sampleRate);
  const learnerTrim = trimmedSampleRange(learner.samples, learner.sampleRate);
  return {
    mode,
    offsetSeconds,
    durationRatio:
      expectedDurationSeconds > 0 ? learner.durationSeconds / expectedDurationSeconds : 1,
    confidence,
    referencePeaks: computePeaks(
      reference.samples.subarray(referenceTrim.start, referenceTrim.end),
    ),
    learnerPeaks: computePeaks(learner.samples.subarray(learnerTrim.start, learnerTrim.end)),
  };
}
