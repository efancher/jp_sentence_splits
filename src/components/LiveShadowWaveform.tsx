import { useEffect, useMemo, useRef, useState } from 'react';

import { afterIndex, leadInIndex, liveWindowBuckets, nativeIndex, padBuckets } from '../lib/liveWindow';
import { LivePitchCapture, saveCaptureFile } from '../lib/livePitchCapture';
import { createLivePitchGuard, estimateFramePitch, extractPitch, hzToRelativeSemitones, medianHz } from '../lib/pitch';
import type { TimeRangeMs } from '../lib/recording';
import {
  LIVE_PITCH_FRAME_SAMPLES,
  livePitchDisplayHalfSpan,
  LIVE_WAVEFORM_BUCKETS,
  MediaClockSmoother,
  defaultOutputLatencySeconds,
  reportedOutputLatencySeconds,
  canonicalizeAudioBuffer,
  computePeaks,
  decodeAudioBuffer,
  emptyLivePeaks,
  emptyLivePitchBuckets,
  gentleLiveGain,
  livePeaksFromAmplitudes,
  peakMagnitude,
  peaksToPolyline,
  pitchBucketsToRuns,
  hzToAbsoluteSemitones,
  RAW_PITCH_REF_HZ,
  pitchFramesToBucketSemitones,
  pitchValueY,
  rawPitchRange,
  rawPitchTicks,
  sliceCanonicalAudio,
  type WavePeak,
} from '../lib/waveform';

const VIEW_WIDTH = 600;
const WAVE_HEIGHT = 96;
const PITCH_HEIGHT = 120;
const PITCH_ESTIMATE_EVERY_N_FRAMES = 2;
/**
 * Live frames come from the raw (no AGC / noise suppression) shadow mic, so a quiet voice sits well under the
 * offline 0.01 RMS gate, and the strict first-dip YIN rule drops soft or breathy vowels the offline reference
 * track (fallback 0.35) keeps. Match the offline sensitivity; YIN's confidence gate still rejects noise.
 */
const LIVE_PITCH_OPTIONS = { rmsThreshold: 0.003, fallbackThreshold: 0.35 };
/** Voiced-frame count before the learner's running median is stable enough to normalize against. */
const LIVE_PITCH_MIN_VOICED_FRAMES = 5;

/**
 * Ported from ~/projects/shadowing/web/src/components/LiveShadowWaveform.tsx.
 * Amplitude-only landed in Phase 8.3; the pitch-contour half (deferred at
 * the time, since it needed the DSP port that's Phase 8.4a's scope)
 * landed here. One adaptation kept from 8.3: takes a `referenceBlob` prop
 * directly instead of a DB asset-id lookup.
 */
export function LiveShadowWaveform({
  referenceBlob,
  active,
  getMediaTime,
  analyser,
  sampleRate = 48_000,
  range,
  showWaveform = true,
  wrapSeconds,
  isHeld,
  leadInMs,
  tailMs,
  playbackRate,
  getLeadInRemainingMs,
  pitchScale = 'normalized',
  outputLatencySeconds,
  inputLabel,
}: {
  /**
   * 'normalized' (default) centres each voice on its own median; 'raw' plots both at their true absolute pitch
   * (Hz on a log axis) with no per-speaker centring.
   */
  pitchScale?: 'normalized' | 'raw';
  /** Manual override for how far the playhead trails the player's clock (headphone delay); omit to use the browser-reported delay, else a default. */
  outputLatencySeconds?: number;
  /** Label of the mic in use, to tell wired from Bluetooth when picking the default delay. */
  inputLabel?: string;
  referenceBlob: Blob;
  active: boolean;
  /** Current reference media time in seconds (shadow player clock). */
  getMediaTime: () => number;
  /** Shared analyser from ShadowReferencePlayer (do not open a second AudioContext). */
  analyser: AnalyserNode | undefined;
  sampleRate?: number;
  /**
   * Zooms the reference/live display to a sub-span of `referenceBlob`
   * (e.g. one word within a full sentence clip) instead of the whole clip.
   * `getMediaTime()` still reports the full clip's timeline; ticks are
   * rebased to `range.startMs` before mapping into buckets. Omit for the
   * original whole-clip behavior (ShadowPage's hands-free loop).
   */
  range?: TimeRangeMs;
  /** Draw the amplitude waveform above the pitch chart. ShadowPage's loop shows pitch only. */
  showWaveform?: boolean;
  /** Wrap the pitch chart into stacked rows of this many seconds; omit for a single row. */
  wrapSeconds?: number;
  /**
   * While true (ShadowPage's pause between loop reps) the display freezes on the
   * finished rep; the live line is only wiped when the next rep starts.
   */
  isHeld?: () => boolean;
  /**
   * The lead-in (wall-clock ms) before the native starts each rep and the pause (ms) after it ends. The chart
   * widens to cover both, so the learner's voice is drawn from the moment recording starts and past the native's
   * end, with the native contour kept at its true position in between. Omit for the native span only.
   */
  leadInMs?: number;
  tailMs?: number;
  /** Playback speed, to convert the wall-clock lead-in / pause into chart time. */
  playbackRate?: number;
  /** Milliseconds left on the lead-in countdown (0 once the native is playing). */
  getLeadInRemainingMs?: () => number;
}) {
  const [referencePeaks, setReferencePeaks] = useState<WavePeak[]>([]);
  const [referencePitchBuckets, setReferencePitchBuckets] = useState<Array<number | null>>([]);
  const [referenceRawBuckets, setReferenceRawBuckets] = useState<Array<number | null>>([]);
  /** Live voice as semitones above RAW_PITCH_REF_HZ, drawn instead of `livePitchBuckets` in raw mode. */
  const [liveRawBuckets, setLiveRawBuckets] = useState<Array<number | null>>([]);
  /** Lowest / highest raw live reading this loop, so the raw axis only ever widens rather than rescaling each frame. */
  const [liveRawExtent, setLiveRawExtent] = useState<{ min: number; max: number } | null>(null);
  const liveRawExtentRef = useRef<{ min: number; max: number } | null>(null);
  const isRaw = pitchScale === 'raw';
  const isRawRef = useRef(isRaw);
  isRawRef.current = isRaw;
  const [referenceMedianHz, setReferenceMedianHz] = useState<number | null>(null);
  const [durationSeconds, setDurationSeconds] = useState(0);
  const [livePeaks, setLivePeaks] = useState<WavePeak[]>([]);
  const [livePitchBuckets, setLivePitchBuckets] = useState<Array<number | null>>([]);
  const [liveMedianHz, setLiveMedianHz] = useState<number | null>(null);
  const [playheadIndex, setPlayheadIndex] = useState(0);
  const [error, setError] = useState<string>();
  /** Per-bucket max-abs amplitude for the *current* rep; display gain is applied at render. */
  const liveAmpRef = useRef<number[]>([]);
  /** Per-bucket sum / count of voiced Hz readings in the current rep — averaged at render, like the reference contour. */
  const liveHzSumRef = useRef<number[]>([]);
  const liveHzCountRef = useRef<number[]>([]);
  /** Every voiced Hz reading across all reps this loop — a slow-moving normalization centre so the contour doesn't jump each rep. */
  const liveVoicedHzRef = useRef<number[]>([]);
  const livePitchGuardRef = useRef(createLivePitchGuard());
  /** Rolling record of the frames analysed, for the "Save pitch debug capture" button. */
  const captureRef = useRef(new LivePitchCapture());
  /** Last raw media time, to spot the reference `<audio loop>` wrapping back to the start of a new rep. */
  const lastMediaTimeRef = useRef(0);
  const referenceMagnitudeRef = useRef(0);
  const rafRef = useRef<number | undefined>(undefined);
  const frameCountRef = useRef(0);
  const outputLatencyRef = useRef(outputLatencySeconds);
  const clockRef = useRef(new MediaClockSmoother());
  const inputLabelRef = useRef(inputLabel);
  inputLabelRef.current = inputLabel;
  outputLatencyRef.current = outputLatencySeconds;
  const getMediaTimeRef = useRef(getMediaTime);
  getMediaTimeRef.current = getMediaTime;
  const isHeldRef = useRef(isHeld);
  isHeldRef.current = isHeld;
  const wasHeldRef = useRef(false);
  /** Wall-clock time the current pause began, to place the voice in the after-window. */
  const heldSinceRef = useRef(0);
  const playbackRateRef = useRef(playbackRate ?? 1);
  playbackRateRef.current = playbackRate ?? 1;
  const getLeadInRemainingRef = useRef(getLeadInRemainingMs);
  getLeadInRemainingRef.current = getLeadInRemainingMs;
  const rangeStartMs = range?.startMs;
  const rangeEndMs = range?.endMs;

  const win = useMemo(
    () => liveWindowBuckets(referencePeaks.length, durationSeconds, (leadInMs ?? 0) / 1000, (tailMs ?? 0) / 1000, playbackRate ?? 1),
    [referencePeaks.length, durationSeconds, leadInMs, tailMs, playbackRate],
  );
  const paddedPeaks = useMemo(() => padBuckets(referencePeaks, win, { min: 0, max: 0 }), [referencePeaks, win]);
  const displayHalfSpan = useMemo(() => livePitchDisplayHalfSpan(referencePitchBuckets), [referencePitchBuckets]);
  const paddedPitch = useMemo(
    () => padBuckets(isRaw ? referenceRawBuckets : referencePitchBuckets, win, null as number | null),
    [isRaw, referenceRawBuckets, referencePitchBuckets, win],
  );
  const rawRange = useMemo(
    () => rawPitchRange(referenceRawBuckets, liveRawExtent ? [liveRawExtent.min, liveRawExtent.max] : []),
    [referenceRawBuckets, liveRawExtent],
  );
  const axisMin = isRaw ? rawRange.min : -displayHalfSpan;
  const axisMax = isRaw ? rawRange.max : displayHalfSpan;

  useEffect(() => {
    let cancelled = false;
    setError(undefined);
    void (async () => {
      try {
        if (!referenceBlob.size) throw new Error('Reference audio is missing.');
        const buffer = await decodeAudioBuffer(referenceBlob);
        const fullCanonical = canonicalizeAudioBuffer(buffer);
        const canonical =
          rangeStartMs !== undefined && rangeEndMs !== undefined
            ? sliceCanonicalAudio(fullCanonical, { startMs: rangeStartMs, endMs: rangeEndMs })
            : fullCanonical;
        const peaks = computePeaks(canonical.samples, LIVE_WAVEFORM_BUCKETS);
        const pitch = extractPitch(canonical);
        if (cancelled) return;
        setReferencePeaks(peaks);
        setDurationSeconds(canonical.durationSeconds);
        setReferenceMedianHz(pitch.medianHz);
        referenceMagnitudeRef.current = peakMagnitude(peaks);
        setReferencePitchBuckets(
          pitchFramesToBucketSemitones(pitch.frames, canonical.durationSeconds, LIVE_WAVEFORM_BUCKETS),
        );
        setReferenceRawBuckets(
          pitchFramesToBucketSemitones(pitch.frames, canonical.durationSeconds, LIVE_WAVEFORM_BUCKETS, RAW_PITCH_REF_HZ),
        );
      } catch (reason) {
        if (!cancelled) {
          setError(reason instanceof Error ? reason.message : 'Could not load reference waveform.');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [referenceBlob, rangeStartMs, rangeEndMs]);

  useEffect(() => {
    if (!active) {
      setPlayheadIndex(0);
      return;
    }
    const buckets = win.total || LIVE_WAVEFORM_BUCKETS;
    liveAmpRef.current = new Array<number>(buckets).fill(0);
    liveHzSumRef.current = new Array<number>(buckets).fill(0);
    liveHzCountRef.current = new Array<number>(buckets).fill(0);
    liveVoicedHzRef.current = [];
    captureRef.current.clear();
    livePitchGuardRef.current = createLivePitchGuard();
    lastMediaTimeRef.current = 0;
    setLivePeaks(emptyLivePeaks(buckets));
    setLivePitchBuckets(emptyLivePitchBuckets(buckets));
    setLiveRawBuckets(emptyLivePitchBuckets(buckets));
    liveRawExtentRef.current = null;
    setLiveRawExtent(null);
    setLiveMedianHz(null);
    clockRef.current.reset();
    setPlayheadIndex(0);
    frameCountRef.current = 0;
    wasHeldRef.current = false;

    if (!analyser || durationSeconds <= 0) return;

    const samples = new Float32Array(analyser.fftSize);

    // Wipe the per-bucket amplitude/pitch buffers at the top of each rep. Without
    // this the contour accretes every past rep's one-shot frames into one
    // ever-denser line that reads as a growing vibration around the median.
    const startRep = () => {
      liveAmpRef.current.fill(0);
      liveHzSumRef.current.fill(0);
      liveHzCountRef.current.fill(0);
    };

    const tick = () => {
      const rawMediaTime = getMediaTimeRef.current();
      // Pause between reps: the finished rep's contour stays on screen (wiped only once the next rep begins),
      // and the learner's voice keeps drawing into the after-window, since a shadow trails the native's end.
      // Once that window is used up the chart just holds.
      // `isHeld` is also true during the lead-in countdown, which draws (it is not a hold), so that is told apart first.
      const leadInRemainingMs = getLeadInRemainingRef.current?.() ?? 0;
      const held = leadInRemainingMs <= 0 && (isHeldRef.current?.() ?? false);
      let index: number;
      if (held) {
        if (!wasHeldRef.current) heldSinceRef.current = performance.now();
        wasHeldRef.current = true;
        lastMediaTimeRef.current = rawMediaTime;
        const afterAt = afterIndex(win, (performance.now() - heldSinceRef.current) / 1000);
        if (afterAt === null) {
          rafRef.current = requestAnimationFrame(tick);
          return;
        }
        index = afterAt;
      } else {
        if (wasHeldRef.current) {
          wasHeldRef.current = false;
          startRep();
        }
        // The reference plays muted through the lead-in and is then rewound, so its clock says nothing about
        // a wrap during it.
        if (leadInRemainingMs <= 0 && lastMediaTimeRef.current - rawMediaTime > durationSeconds / 2) startRep();
        lastMediaTimeRef.current = rawMediaTime;
        if (leadInRemainingMs > 0) {
          index = leadInIndex(win, leadInRemainingMs / 1000);
        } else {
          // Shift left by output latency so drawing tracks what you hear over AirPods,
          // then rebase onto the cropped range's own clock (getMediaTime() still
          // reports position in the *full* clip, not the zoomed-in word span).
          const latency =
            outputLatencyRef.current ??
            reportedOutputLatencySeconds(analyser.context as { outputLatency?: number; baseLatency?: number }) ??
            defaultOutputLatencySeconds(inputLabelRef.current);
          const smoothedMediaTime = clockRef.current.update(rawMediaTime, performance.now(), playbackRateRef.current);
          const latencyAdjusted = Math.max(0, smoothedMediaTime - latency);
          const mediaTime =
            rangeStartMs !== undefined ? Math.max(0, latencyAdjusted - rangeStartMs / 1000) : latencyAdjusted;
          index = nativeIndex(win, Math.min(1, Math.max(0, mediaTime / durationSeconds)));
        }
      }

      analyser.getFloatTimeDomainData(samples);
      let peak = 0;
      for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
      if (index >= 0 && index < buckets) {
        liveAmpRef.current[index] = Math.max(liveAmpRef.current[index] ?? 0, peak);
      }

      frameCountRef.current += 1;
      if (frameCountRef.current % PITCH_ESTIMATE_EVERY_N_FRAMES === 0) {
        const frameStart = Math.max(0, samples.length - LIVE_PITCH_FRAME_SAMPLES);
        const frame = samples.subarray(frameStart);
        const estimated = estimateFramePitch(frame, sampleRate, LIVE_PITCH_OPTIONS);
        let guarded: number | null = null;
        if (estimated.voiced && estimated.hz !== null && index >= 0 && index < buckets) {
          guarded = livePitchGuardRef.current(estimated.hz);
          if (guarded !== null) {
            liveHzSumRef.current[index] = (liveHzSumRef.current[index] ?? 0) + guarded;
            liveHzCountRef.current[index] = (liveHzCountRef.current[index] ?? 0) + 1;
            liveVoicedHzRef.current.push(guarded);
          }
        }
        captureRef.current.push({
          at: performance.now(),
          rawMediaTime,
          leadInRemainingMs,
          held,
          index,
          frame: frame.slice(),
          voiced: estimated.voiced,
          hz: estimated.hz,
          confidence: estimated.confidence,
          guardedHz: guarded,
        });
      }

      // Gain is derived from this rep's levels; the pitch centre (median) is
      // pooled across every rep so the contour's vertical position stays put
      // while its shape is redrawn fresh each rep.
      let liveMagnitude = 0;
      for (const amplitude of liveAmpRef.current) liveMagnitude = Math.max(liveMagnitude, amplitude);
      const gain = gentleLiveGain(liveMagnitude, referenceMagnitudeRef.current);
      // Wait for a few readings before drawing the contour so the median
      // (and thus the whole normalized line) isn't thrashing on the first
      // one or two voiced frames.
      const median =
        liveVoicedHzRef.current.length >= LIVE_PITCH_MIN_VOICED_FRAMES
          ? medianHz(liveVoicedHzRef.current)
          : null;

      setPlayheadIndex(index);
      setLivePeaks(livePeaksFromAmplitudes(liveAmpRef.current, gain));
      setLiveMedianHz(median);
      setLivePitchBuckets(
        liveHzCountRef.current.map((count, bucket) => {
          if (!count || !median || median <= 0) return null;
          const bucketHz = (liveHzSumRef.current[bucket] ?? 0) / count;
          return hzToRelativeSemitones(bucketHz, median);
        }),
      );
      if (isRawRef.current) {
        // Raw view: absolute pitch, so no median is needed and the line draws from the first voiced reading.
        const rawBuckets = liveHzCountRef.current.map((count, bucket) =>
          count ? hzToAbsoluteSemitones((liveHzSumRef.current[bucket] ?? 0) / count) : null,
        );
        setLiveRawBuckets(rawBuckets);
        let extent = liveRawExtentRef.current;
        for (const value of rawBuckets) {
          if (value === null) continue;
          if (!extent) extent = { min: value, max: value };
          else if (value < extent.min || value > extent.max) {
            extent = { min: Math.min(extent.min, value), max: Math.max(extent.max, value) };
          }
        }
        if (extent !== liveRawExtentRef.current) {
          liveRawExtentRef.current = extent;
          setLiveRawExtent(extent);
        }
      }
      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);

    return () => {
      if (rafRef.current !== undefined) cancelAnimationFrame(rafRef.current);
    };
  }, [active, analyser, durationSeconds, rangeStartMs, sampleRate, win]);

  const referenceLine = useMemo(
    () => peaksToPolyline(paddedPeaks, VIEW_WIDTH, WAVE_HEIGHT),
    [paddedPeaks],
  );
  const liveLine = useMemo(
    () =>
      peaksToPolyline(livePeaks, VIEW_WIDTH, WAVE_HEIGHT, active ? playheadIndex : livePeaks.length - 1),
    [active, livePeaks, playheadIndex],
  );
  const playheadX =
    paddedPeaks.length > 1
      ? (playheadIndex / Math.max(1, paddedPeaks.length - 1)) * VIEW_WIDTH
      : 0;

  // Pitch chart rows: equal-time slices of the bucket arrays (one row unless wrapped).
  const bucketCount = paddedPitch.length;
  // Rows wrap by media time, and the chart now also spans the lead-in and pause around the native.
  const chartSeconds = win.perMediaSecond > 0 ? win.total / win.perMediaSecond : durationSeconds;
  const bucketsPerRow =
    wrapSeconds && chartSeconds > wrapSeconds && bucketCount > 0
      ? Math.max(2, Math.round((bucketCount * wrapSeconds) / chartSeconds))
      : Math.max(1, bucketCount);
  const hasWindow = win.before > 0 || win.after > 0;
  const rowCount = Math.max(1, Math.ceil(bucketCount / bucketsPerRow));
  const pitchHeight = rowCount > 1 ? 90 : PITCH_HEIGHT;
  const pitchRows = Array.from({ length: rowCount }, (_, row) => {
    const from = row * bucketsPerRow;
    const to = Math.min(bucketCount, from + bucketsPerRow);
    const widthFrac = (to - from) / bucketsPerRow;
    const rowWidth = VIEW_WIDTH * widthFrac;
    const line = (values: Array<number | null>, upTo?: number) =>
      pitchBucketsToRuns(
        values.slice(from, to),
        rowWidth,
        pitchHeight,
        axisMin,
        axisMax,
        upTo === undefined ? undefined : upTo - from,
      );
    const liveValues = isRaw ? liveRawBuckets : livePitchBuckets;
    const liveUpTo = active ? playheadIndex : liveValues.length - 1;
    const playhead =
      active && playheadIndex >= from && playheadIndex < to
        ? ((playheadIndex - from) / Math.max(1, to - from - 1)) * rowWidth
        : null;
    // Where the native starts and ends in this row, so a voice that starts early or runs on is easy to read.
    const markerX = (bucket: number) =>
      hasWindow && bucket >= from && bucket <= to ? ((bucket - from) / Math.max(1, to - from - 1)) * rowWidth : null;
    return {
      widthFrac,
      rowWidth,
      nativeStartX: markerX(win.before),
      nativeEndX: markerX(win.before + win.native),
      referenceRuns: line(paddedPitch),
      // Rows after the playhead stay empty so a rep redraws top-to-bottom.
      liveRuns: liveUpTo >= from ? line(liveValues, liveUpTo) : [],
      playhead,
    };
  });

  const hzTicks = isRaw ? rawPitchTicks(axisMin, axisMax) : [];

  if (error) return <p className="muted">{error}</p>;
  if (referencePeaks.length === 0) {
    return <p className="muted">Loading live waveform…</p>;
  }

  return (
    <div className="stack">
      {showWaveform ? (
      <div className="stack">
        <span className="muted">Live shadow waveform (your level auto-boosted toward the reference)</span>
        <svg
          viewBox={`0 0 ${VIEW_WIDTH} ${WAVE_HEIGHT}`}
          role="img"
          aria-label="Reference and live recording waveform"
          style={{ width: '100%', height: WAVE_HEIGHT, color: 'var(--text-muted)' }}
        >
          <polyline fill="none" stroke="currentColor" strokeWidth="2" points={referenceLine} />
          {liveLine && (
            <polyline fill="none" stroke="var(--accent)" strokeWidth="2.5" points={liveLine} />
          )}
          {active && (
            <line
              x1={playheadX}
              x2={playheadX}
              y1="0"
              y2={WAVE_HEIGHT}
              stroke="var(--warning)"
              strokeWidth="2"
            />
          )}
        </svg>
      </div>
      ) : null}

      <div className="stack">
        <span className="muted">Live shadow pitch ({isRaw ? 'raw Hz, not normalized' : 'speaker-normalized'})</span>
        {pitchRows.map((row, index) => (
          <svg
            key={index}
            viewBox={`0 0 ${row.rowWidth} ${pitchHeight}`}
            role="img"
            aria-label={
              pitchRows.length > 1
                ? `Reference and live pitch contour (part ${index + 1} of ${pitchRows.length})`
                : 'Reference and live pitch contour'
            }
            style={{ width: `${row.widthFrac * 100}%`, height: pitchHeight, color: 'var(--text-muted)' }}
          >
            {hzTicks.map((tick) => {
              const y = pitchValueY(tick.semitones, pitchHeight, axisMin, axisMax);
              return (
                <g key={`t${tick.hz}`}>
                  <line x1="0" x2={row.rowWidth} y1={y} y2={y} stroke="currentColor" strokeOpacity="0.2" strokeDasharray="2 4" />
                  <text x="2" y={y - 2} fontSize="9" fill="currentColor" fillOpacity="0.7">
                    {tick.hz} Hz
                  </text>
                </g>
              );
            })}
            {row.referenceRuns.map((points, runIndex) => (
              <polyline
                key={`r${runIndex}`}
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                points={points}
              />
            ))}
            {row.liveRuns.map((points, runIndex) => (
              <polyline
                key={`l${runIndex}`}
                fill="none"
                stroke="var(--accent)"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                points={points}
              />
            ))}
            {[row.nativeStartX, row.nativeEndX].map((x, markerIndex) =>
              x === null ? null : (
                <line
                  key={`m${markerIndex}`}
                  x1={x}
                  x2={x}
                  y1="0"
                  y2={pitchHeight}
                  stroke="currentColor"
                  strokeOpacity="0.35"
                  strokeDasharray="3 4"
                  strokeWidth="1"
                />
              ),
            )}
            {row.playhead !== null && (
              <line
                x1={row.playhead}
                x2={row.playhead}
                y1="0"
                y2={pitchHeight}
                stroke="var(--warning)"
                strokeWidth="2"
              />
            )}
          </svg>
        ))}
        <p className="muted">
          {isRaw
            ? 'Gold is your live voice vs the reference contour at true pitch — absolute Hz, nothing centred or scaled, so your line sits at your own height'
            : 'Gold is your live voice vs the reference contour — each is centred on its own median pitch, so match the shape, not the height'}
          {referenceMedianHz ? ` (ref ${Math.round(referenceMedianHz)} Hz` : ''}
          {referenceMedianHz && liveMedianHz ? `, you ${Math.round(liveMedianHz)} Hz` : ''}
          {referenceMedianHz ? ')' : ''}
          {active ? '' : ' — start recording to draw'}.
          {hasWindow ? ' The dashed lines mark where the reference starts and ends; your line is drawn from the moment recording starts and keeps going through the pause.' : ''}
        </p>
        <button
          type="button"
          className="secondary"
          onClick={() =>
            void saveCaptureFile(
              captureRef.current.toJson({
                sampleRate,
                durationSeconds,
                rangeStartMs,
                rangeEndMs,
                playbackRate: playbackRate ?? 1,
                leadInMs,
                tailMs,
                buckets: win.total,
                liveMedianHz,
                referenceMedianHz,
                userAgent: navigator.userAgent,
              }),
              `pitch-capture-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
            )
          }
        >
          Save pitch debug capture
        </button>
      </div>
    </div>
  );
}
