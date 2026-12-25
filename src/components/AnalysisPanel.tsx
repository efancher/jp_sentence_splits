import { useEffect, useMemo, useState } from 'react';

import {
  getAttemptAlignment,
  getAttemptTranscription,
  getReferenceAlignment,
  getVocabularyOccurrenceCandidates,
  listAttemptAnalysisSummariesForSentence,
  recordShadowingEncounter,
  reportSyncIssue,
  saveAttemptAlignment,
  saveAttemptAnalysisSummary,
  saveAttemptTranscription,
  saveReferenceAlignment,
  saveReferencePitchTrack,
} from '../db/repository';
import { resolveInflectedPitchAccent } from '../lib/pitchAccentShift';
import type { AlignmentResult } from '../domain/types';
import { loadOrComputeAlignment } from '../lib/alignmentCache';
import { transcribeAudio } from '../lib/analysisApi';
import type { TimeRangeMs } from '../lib/recording';
import type { PitchAnalysisPayload } from '../lib/pitch';
import { extractPitch, PITCH_TRACK_VERSION, voicedTimeSpan } from '../lib/pitch';
import { RawPitchOverlay } from './RawPitchOverlay';
import { buildTimingObservations, confidenceFromSignal } from '../lib/timingObservations';
import type { TimingObservation } from '../lib/timingObservations';
import { buildAcousticSpotCheckObservations } from '../lib/acousticSpotChecks';
import { buildPitchTimingObservations } from '../lib/pitchTimingObservations';
import {
  buildLearnerPitchAccentShapes,
  buildPitchAccentShapeObservations,
  type PitchAccentTarget,
} from '../lib/pitchAccentObservations';
import type { MoraPitchClass } from '../lib/pitchAccentShape';
import { trailingBunsetsuParticles } from '../lib/sentencePitchAccent';
import type { MoraUnit } from '../lib/mora';
import { buildKanaTimeline } from '../lib/kanaTimeline';
import { buildWordTimingObservations } from '../lib/wordTimingObservations';
import { buildAsrObservations } from '../lib/asrObservations';
import { compareObservations, rankObservations, selectPrimaryObservation } from '../lib/feedbackRanking';
import { categorizeObservations } from '../lib/pronunciationHistory';
import { computeSpectrogram, type Spectrogram } from '../lib/spectrogram';
import { KanaTimelineRow } from './KanaTimelineRow';
import { TimingLane } from './TimingLane';
import { buildTimingLane } from '../lib/timingLane';
import { SegmentTimingChart } from './SegmentTimingChart';
import { SentencePitchAccentRow } from './SentencePitchAccentRow';
import { PhrasePitchView } from './PhrasePitchView';
import { buildPhrasePitch } from '../lib/phrasePitch';
import { toPhraseSnapshot } from '../lib/attemptPitchGrid';
import { buildPhrasePitchSnapshot } from '../lib/phrasePitchSnapshot';
import { SpectrogramCanvas } from './SpectrogramCanvas';
import {
  analyzeAlignment,
  canonicalizeAudioBuffer,
  decodeAudioBuffer,
  peakMagnitude,
  peaksToPolyline,
  sliceCanonicalAudio,
  type AlignmentMode,
  type CanonicalAudio,
  type WavePeak,
} from '../lib/waveform';

/** Same cache-then-fetch contract as `loadOrComputeAlignment`, for ASR (Phase 9, Milestone 7). */
async function loadTranscription(
  attemptId: string,
  blob: Blob,
  prompt: string,
): Promise<string | undefined> {
  const cached = await getAttemptTranscription(attemptId);
  if (cached !== undefined) return cached;
  const fetched = await transcribeAudio(blob, prompt);
  if (fetched) await saveAttemptTranscription(attemptId, fetched);
  return fetched ?? undefined;
}

function WordTimingRow({ words, label }: { words: AlignmentResult['words']; label: string }) {
  const audible = words.filter((word) => word.text && word.text !== '<eps>');
  if (audible.length === 0) return null;
  return (
    <div className="row mora-row" aria-label={label}>
      {audible.map((word, index) => (
        <span key={`${word.text}-${index}`} className="chip jp">
          {word.text}{' '}
          <span className="muted">{Math.round((word.end - word.start) * 1000)}ms</span>
        </span>
      ))}
    </div>
  );
}

const WAVE_WIDTH = 600;
const WAVE_HEIGHT = 80;
const PITCH_WIDTH = 600;
const PITCH_HEIGHT = 120;
const ALIGNMENT_MODES: AlignmentMode[] = ['original', 'onset-aligned', 'time-normalized'];

/**
 * Below this timing- and pitch-severity, a settled analysis is treated as
 * "close to the reference" and auto-logs the shadowing→SRS natural
 * encounter (`recordShadowingEncounter`) — the computed read is steadier
 * than a self-rating and it's what the learner checks anyway. Roughly lines
 * up with `pronunciationHistory`'s `MUCH_CLOSER_THRESHOLD` (0.15).
 */
const SHADOW_ENCOUNTER_MAX_SEVERITY = 0.2;

/**
 * Ported from
 * ~/projects/shadowing/web/src/components/AnalysisPanel.tsx for Phase
 * 8.4b. Two deliberate adaptations: takes `referenceBlob`/`learnerBlob`
 * directly instead of DB asset ids (matching the Phase 8 blob-based
 * pattern established since 8.3), and skips the source's
 * `AnalysisService` caching layer (a `derivedAnalyses` table this app
 * doesn't have) — clips are short enough to just recompute on open.
 */
function PeakWaveform({ peaks, label }: { peaks: WavePeak[]; label: string }) {
  const points = useMemo(() => {
    // Normalize each clip to its own peak so a quiet learner take and a
    // loud reference are compared by shape, not absolute loudness.
    const magnitude = peakMagnitude(peaks);
    const scaled =
      magnitude > 0
        ? peaks.map((peak) => ({ min: peak.min / magnitude, max: peak.max / magnitude }))
        : peaks;
    return peaksToPolyline(scaled, WAVE_WIDTH, WAVE_HEIGHT);
  }, [peaks]);
  return (
    <div className="stack">
      <span className="muted">{label}</span>
      <svg
        viewBox={`0 0 ${WAVE_WIDTH} ${WAVE_HEIGHT}`}
        role="img"
        aria-label={`${label} waveform`}
        style={{ width: '100%', height: WAVE_HEIGHT, color: 'var(--text-muted)' }}
      >
        <polyline fill="none" stroke="currentColor" strokeWidth="2" points={points} />
      </svg>
    </div>
  );
}

function PitchCanvas({
  pitch,
  label,
  mode,
  dashed,
  kana,
  timeWindow,
  valueRange,
}: {
  pitch?: PitchAnalysisPayload;
  label: string;
  mode: 'hz' | 'semitones';
  dashed?: boolean;
  kana?: ReturnType<typeof buildKanaTimeline>;
  /** Clip-relative seconds to map across the full width — the speech span, shared in spirit with the paired canvas so the two contours line up. Falls back to frame-index scaling when absent. */
  timeWindow?: { start: number; end: number };
  /** Shared y-axis min/max (semitones), so contour *magnitude* is comparable between the two canvases and a flat delivery reads as flat rather than being stretched to full height. */
  valueRange?: { min: number; max: number };
}) {
  const runs = useMemo(() => {
    if (!pitch || pitch.frames.length === 0) return [];
    const values = pitch.frames
      .map((frame) => (mode === 'hz' ? frame.hz : frame.relativeSemitones))
      .filter((value): value is number => value !== null);
    if (values.length === 0) return [];
    const min = valueRange ? valueRange.min : Math.min(...values);
    const max = valueRange ? valueRange.max : Math.max(...values);
    const span = Math.max(0.001, max - min);
    const windowSpan = timeWindow ? Math.max(0.001, timeWindow.end - timeWindow.start) : 0;
    // Unvoiced / out-of-window frames break the line into separate runs so the
    // contour is left empty there rather than bridged across the gap.
    const result: string[] = [];
    let current: string[] = [];
    const flush = () => {
      if (current.length === 1) {
        const [px, py] = current[0]!.split(',');
        current.push(`${Number(px) + 0.01},${py}`);
      }
      if (current.length > 0) result.push(current.join(' '));
      current = [];
    };
    pitch.frames.forEach((frame, index) => {
      const value = mode === 'hz' ? frame.hz : frame.relativeSemitones;
      const outOfWindow =
        timeWindow !== undefined &&
        (frame.timeSeconds < timeWindow.start || frame.timeSeconds > timeWindow.end);
      if (value === null || !frame.voiced || outOfWindow) {
        flush();
        return;
      }
      const x = timeWindow
        ? ((frame.timeSeconds - timeWindow.start) / windowSpan) * PITCH_WIDTH
        : (index / Math.max(1, pitch.frames.length - 1)) * PITCH_WIDTH;
      const y = PITCH_HEIGHT - ((value - min) / span) * (PITCH_HEIGHT - 12) - 6;
      current.push(`${x},${y}`);
    });
    flush();
    return result;
  }, [pitch, mode, timeWindow, valueRange]);

  return (
    <div className="stack">
      <span className="muted">{label}</span>
      {runs.length > 0 ? (
        <svg
          viewBox={`0 0 ${PITCH_WIDTH} ${PITCH_HEIGHT}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={`${label} pitch contour`}
          style={{ width: '100%', height: PITCH_HEIGHT, color: 'var(--text-muted)' }}
        >
          {runs.map((points, runIndex) => (
            <polyline
              key={runIndex}
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeDasharray={dashed ? '6 4' : undefined}
              points={points}
            />
          ))}
        </svg>
      ) : (
        <span className="muted" style={{ fontSize: '0.8em' }}>
          {pitch
            ? 'Too little voiced sound to plot a contour.'
            : 'Audio for this clip couldn’t be read on this device.'}
        </span>
      )}
      {kana && runs.length > 0 ? <KanaTimelineRow entries={kana} label={`${label} syllables`} /> : null}
    </div>
  );
}

export function AnalysisPanel({
  sentenceId,
  referenceAudioId,
  referenceBlob,
  attemptId,
  attemptCreatedAt,
  learnerBlob,
  transcript,
  moraUnits,
  hasReading,
  durationHintSeconds,
  targetRange,
  referencePlaybackRate,
  onProposeSegment,
}: {
  /** History records (Phase 9, Milestone 8) are grouped by sentence. */
  sentenceId: string;
  /** Cache key for the reference clip's server alignment (Phase 9, Milestone 2b). */
  referenceAudioId: string;
  referenceBlob: Blob;
  /** Cache key for the learner attempt's server alignment (Phase 9, Milestone 2b). */
  attemptId: string;
  /** The attempt's own recording time — history is ordered/labeled by this, not analysis time. */
  attemptCreatedAt: string;
  learnerBlob: Blob;
  /** Plain Japanese sentence text sent to the alignment service. */
  transcript: string;
  /** Mora/kana segmentation of the sentence reading, for the pitch-contour syllable ruler. */
  moraUnits: MoraUnit[];
  hasReading: boolean;
  durationHintSeconds: number;
  /** Restricts the reference side to this sub-range (Phase 8.2's practice-target isolation). */
  targetRange?: TimeRangeMs;
  /** Rate the learner played the reference at while recording this attempt (e.g. 0.5 for half-speed shadowing). Undefined for attempts recorded before this was tracked — treated as native speed. */
  referencePlaybackRate?: number;
  /**
   * Applies the "Focus on this" primary issue's segment as the reference
   * player's practice-target range (Phase 9, Milestone 5/6) — reuses the
   * existing loop/A-B mechanism (Phase 8.2) rather than a new one.
   */
  onProposeSegment?: (range: TimeRangeMs) => void;
}) {
  const [mode, setMode] = useState<AlignmentMode>('original');
  const [pitchMode, setPitchMode] = useState<'hz' | 'semitones' | 'raw'>('semitones');
  /** The "All observations" list only mounts once opened — collapsed really means absent, not just visually hidden (matters for cross-recording occurrence counts elsewhere in this panel). */
  const [allObservationsOpen, setAllObservationsOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [referencePitch, setReferencePitch] = useState<PitchAnalysisPayload>();
  const [learnerPitch, setLearnerPitch] = useState<PitchAnalysisPayload>();
  const [showSpectrogram, setShowSpectrogram] = useState(false);
  const [spectrograms, setSpectrograms] = useState<{
    reference: Spectrogram;
    learner: Spectrogram;
  }>();
  const [alignment, setAlignment] = useState<{
    referencePeaks: WavePeak[];
    learnerPeaks: WavePeak[];
    offsetSeconds: number;
    durationRatio: number;
    confidence: ReturnType<typeof confidenceFromSignal>;
  }>();
  /** Most recent attempt for this sentence strictly before this one, for the cross-recording comparison below — undefined until loaded, or if this is the first attempt. */
  const [previousSummary, setPreviousSummary] = useState<{
    primaryIssueKind?: string;
    primaryIssueMessage?: string;
    primaryIssueSeverity?: number;
  }>();
  /** Set once this attempt's settled analysis was close enough to log a shadowing→SRS natural encounter (see `SHADOW_ENCOUNTER_MAX_SEVERITY`). */
  const [encounterLogged, setEncounterLogged] = useState(false);

  useEffect(() => {
    let active = true;
    void listAttemptAnalysisSummariesForSentence(sentenceId).then((summaries) => {
      if (!active) return;
      const previous = summaries
        .filter((summary) => summary.id !== attemptId && summary.createdAt < attemptCreatedAt)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      setPreviousSummary(previous);
    });
    return () => {
      active = false;
    };
  }, [sentenceId, attemptId, attemptCreatedAt]);

  /** Confirmed vocabulary for this sentence with dictionary pitch-accent data — targets for pitchAccentObservations below. */
  const [pitchAccentTargets, setPitchAccentTargets] = useState<PitchAccentTarget[]>([]);

  useEffect(() => {
    let active = true;
    void getVocabularyOccurrenceCandidates([sentenceId]).then((occurrences) => {
      if (!active) return;
      setPitchAccentTargets(
        occurrences.flatMap((occurrence) => {
          const resolved = resolveInflectedPitchAccent(occurrence);
          if (!resolved) return [];
          // Use the resolver's own full conjugated surface, not the stored
          // occurrence surfaceForm — that can be a truncated stem (言い for
          // 言います), which would look up "what follows" from mid-word.
          const { surfaceForm } = resolved;
          const found = occurrence.sentence.japanese.indexOf(surfaceForm);
          return [
            {
              surfaceForm,
              reading: resolved.reading,
              pitchAccentPositions: [resolved.position],
              followingMora:
                found >= 0
                  ? trailingBunsetsuParticles(occurrence.sentence.japanese, found + surfaceForm.length)
                  : '',
            },
          ];
        }),
      );
    });
    return () => {
      active = false;
    };
  }, [sentenceId]);

  useEffect(() => {
    let active = true;
    setBusy(true);
    setError(undefined);
    void (async () => {
      try {
        // Decode the two clips independently: an older attempt recorded in a
        // codec this browser's `decodeAudioData` won't accept (or an
        // iOS-corrupted IndexedDB blob) must not blank the *reference*
        // contour/waveform too — that side is fine and still worth showing.
        let referenceCanonical: CanonicalAudio | undefined;
        let learnerCanonical: CanonicalAudio | undefined;
        const unreadable: string[] = [];
        try {
          const referenceFull = canonicalizeAudioBuffer(await decodeAudioBuffer(referenceBlob));
          referenceCanonical = targetRange
            ? sliceCanonicalAudio(referenceFull, targetRange)
            : referenceFull;
        } catch {
          unreadable.push('the reference clip');
        }
        try {
          learnerCanonical = canonicalizeAudioBuffer(await decodeAudioBuffer(learnerBlob));
        } catch {
          unreadable.push('your recording');
        }
        if (!active) return;

        const refPitch = referenceCanonical ? extractPitch(referenceCanonical) : undefined;
        const learnPitch = learnerCanonical ? extractPitch(learnerCanonical) : undefined;
        setReferencePitch(refPitch);
        setCanonicalClips(
          referenceCanonical && learnerCanonical
            ? { reference: referenceCanonical, learner: learnerCanonical }
            : undefined,
        );
        setLearnerPitch(learnPitch);
        setSpectrograms(
          referenceCanonical && learnerCanonical
            ? {
                reference: computeSpectrogram(
                  referenceCanonical.samples,
                  referenceCanonical.sampleRate,
                ),
                learner: computeSpectrogram(
                  learnerCanonical.samples,
                  learnerCanonical.sampleRate,
                ),
              }
            : undefined,
        );
        // Warm the shared cache for the review / shadowing pitch overlay —
        // only when this is the whole clip, not a practice-target slice.
        if (refPitch && !targetRange) void saveReferencePitchTrack(referenceAudioId, refPitch);

        if (referenceCanonical && learnerCanonical) {
          const alignmentResult = await analyzeAlignment(
            referenceBlob,
            learnerBlob,
            mode,
            targetRange,
            referencePlaybackRate,
          );
          if (!active) return;
          setAlignment({
            referencePeaks: alignmentResult.referencePeaks,
            learnerPeaks: alignmentResult.learnerPeaks,
            offsetSeconds: alignmentResult.offsetSeconds,
            durationRatio: alignmentResult.durationRatio,
            confidence: alignmentResult.confidence,
          });
        } else {
          setAlignment(undefined);
        }

        if (active && unreadable.length > 0) {
          setError(
            `Couldn't read the audio for ${unreadable.join(' and ')} on this device — ` +
              'the pitch and waveform views need an audio format this browser can decode.',
          );
        }
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : 'Analysis failed.');
      } finally {
        if (active) setBusy(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [referenceAudioId, referenceBlob, learnerBlob, mode, targetRange, referencePlaybackRate]);

  const [canonicalClips, setCanonicalClips] = useState<{
    reference: CanonicalAudio;
    learner: CanonicalAudio;
  }>();
  const [serverAlignment, setServerAlignment] = useState<{
    reference?: AlignmentResult;
    learner?: AlignmentResult;
  }>();
  const [serverAlignmentStatus, setServerAlignmentStatus] = useState<
    'idle' | 'loading' | 'unavailable' | 'ready'
  >('idle');

  // Separate from the effect above on purpose: local pitch/waveform
  // analysis is fast and should never wait on this — the alignment
  // service can take up to ~45s on a cold start, and is expected to be
  // unreachable sometimes (off-tailnet). See loadAlignment's contract.
  useEffect(() => {
    let active = true;
    setServerAlignmentStatus('loading');
    setServerAlignment(undefined);
    void (async () => {
      const [reference, learner] = await Promise.all([
        loadOrComputeAlignment(
          referenceAudioId,
          referenceBlob,
          transcript,
          getReferenceAlignment,
          saveReferenceAlignment,
        ),
        loadOrComputeAlignment(
          attemptId,
          learnerBlob,
          transcript,
          getAttemptAlignment,
          saveAttemptAlignment,
        ),
      ]);
      if (!active) return;
      if (!reference && !learner) {
        setServerAlignmentStatus('unavailable');
        return;
      }
      setServerAlignment({ reference, learner });
      setServerAlignmentStatus('ready');
    })();
    return () => {
      active = false;
    };
  }, [referenceAudioId, referenceBlob, attemptId, learnerBlob, transcript]);

  const [transcribedText, setTranscribedText] = useState<string>();
  const [asrSettled, setAsrSettled] = useState(false);

  // A third, independent effect (Phase 9, Milestone 7) — ASR is a
  // secondary, non-authoritative signal on the learner recording only
  // (the reference transcript is already known), and shouldn't block or
  // be blocked by the alignment fetch above.
  useEffect(() => {
    let active = true;
    setTranscribedText(undefined);
    setAsrSettled(false);
    void (async () => {
      const text = await loadTranscription(attemptId, learnerBlob, transcript);
      if (!active) return;
      setTranscribedText(text);
      setAsrSettled(true);
    })();
    return () => {
      active = false;
    };
  }, [attemptId, learnerBlob, transcript]);

  const confidence = confidenceFromSignal({
    hasReading,
    voicedRatio: Math.min(referencePitch?.voicedRatio ?? 0, learnerPitch?.voicedRatio ?? 0),
    alignmentConfidence: alignment?.confidence,
    origin: 'heuristic',
  });
  const observations = buildTimingObservations({
    referenceDuration: referencePitch?.durationSeconds ?? durationHintSeconds,
    learnerDuration: learnerPitch?.durationSeconds ?? durationHintSeconds,
    referencePitch,
    learnerPitch,
    confidence,
    referencePlaybackRate,
  });
  const segmentObservations = useMemo(() => {
    if (!serverAlignment?.reference || !serverAlignment.learner) return [];
    return buildWordTimingObservations({
      reference: serverAlignment.reference,
      learner: serverAlignment.learner,
    });
  }, [serverAlignment]);
  const acousticObservations = useMemo(() => {
    if (!canonicalClips || !serverAlignment?.reference || !serverAlignment.learner) return [];
    try {
      return buildAcousticSpotCheckObservations(
        {
          audio: canonicalClips.reference,
          words: serverAlignment.reference.words,
          timeOffsetSeconds: targetRange ? targetRange.startMs / 1000 : 0,
        },
        { audio: canonicalClips.learner, words: serverAlignment.learner.words },
      );
    } catch {
      return [];
    }
  }, [canonicalClips, serverAlignment, targetRange]);
  const pitchTimingObservations = useMemo(() => {
    if (!serverAlignment?.reference || !serverAlignment.learner || !referencePitch || !learnerPitch) {
      return [];
    }
    return buildPitchTimingObservations({
      referenceWords: serverAlignment.reference.words,
      learnerWords: serverAlignment.learner.words,
      referencePitch,
      learnerPitch,
      referenceTimeOffsetSeconds: targetRange ? targetRange.startMs / 1000 : 0,
    });
  }, [serverAlignment, referencePitch, learnerPitch, targetRange]);

  // Speech-anchored x-axis for the two pitch contours: each is drawn across
  // its own voiced span, so "start of speech → end of speech" fills the
  // width on both and the reference (often cut with trailing room tone)
  // stops looking compressed next to a tightly-trimmed learner take.
  const referencePitchWindow = useMemo(
    () => voicedTimeSpan(referencePitch),
    [referencePitch],
  );
  const learnerPitchWindow = useMemo(() => voicedTimeSpan(learnerPitch), [learnerPitch]);

  // Shared y-axis (semitones from each speaker's own median — already
  // per-speaker-normalized upstream, so this compares how far the pitch
  // *moves*, never absolute register). Only when both contours exist.
  const sharedPitchRange = useMemo(() => {
    if (pitchMode !== 'semitones' || !referencePitch || !learnerPitch) return undefined;
    const values = [...referencePitch.frames, ...learnerPitch.frames]
      .filter((frame) => frame.voiced && frame.relativeSemitones !== null)
      .map((frame) => frame.relativeSemitones as number);
    if (values.length < 2) return undefined;
    const min = Math.min(...values);
    const max = Math.max(...values);
    const pad = Math.max(0.5, (max - min) * 0.08);
    return { min: min - pad, max: max + pad };
  }, [pitchMode, referencePitch, learnerPitch]);

  const referenceKanaTimeline = useMemo(() => {
    if (!serverAlignment?.reference || !referencePitch) return undefined;
    const window = referencePitchWindow;
    return buildKanaTimeline({
      words: serverAlignment.reference.words,
      moraUnits,
      durationSeconds: window
        ? window.end - window.start
        : referencePitch.durationSeconds,
      timeOffsetSeconds:
        (targetRange ? targetRange.startMs / 1000 : 0) + (window?.start ?? 0),
    });
  }, [serverAlignment, referencePitch, referencePitchWindow, moraUnits, targetRange]);

  const learnerKanaTimeline = useMemo(() => {
    if (!serverAlignment?.learner || !learnerPitch) return undefined;
    const window = learnerPitchWindow;
    return buildKanaTimeline({
      words: serverAlignment.learner.words,
      moraUnits,
      durationSeconds: window ? window.end - window.start : learnerPitch.durationSeconds,
      timeOffsetSeconds: window?.start ?? 0,
    });
  }, [serverAlignment, learnerPitch, learnerPitchWindow, moraUnits]);

  const [matchLaneSpeed, setMatchLaneSpeed] = useState(false);
  const timingLane = useMemo(() => {
    if (!serverAlignment?.reference || !serverAlignment.learner) return undefined;
    const build = (alignment: AlignmentResult, offset: number) =>
      buildKanaTimeline({
        words: alignment.words,
        moraUnits,
        durationSeconds: alignment.durationSeconds,
        timeOffsetSeconds: offset,
      });
    return buildTimingLane({
      reference: build(serverAlignment.reference, targetRange ? targetRange.startMs / 1000 : 0),
      learner: build(serverAlignment.learner, 0),
      matchSpeed: matchLaneSpeed,
      referenceRate: referencePlaybackRate,
    });
  }, [serverAlignment, moraUnits, targetRange, matchLaneSpeed, referencePlaybackRate]);

  const phrasePitch = useMemo(() => {
    if (!serverAlignment?.reference || !referencePitch) return undefined;
    return buildPhrasePitch({
      reference: {
        words: serverAlignment.reference.words,
        pitch: referencePitch,
        pitchOffsetSeconds: targetRange ? targetRange.startMs / 1000 : 0,
      },
      learner:
        serverAlignment.learner && learnerPitch
          ? { words: serverAlignment.learner.words, pitch: learnerPitch }
          : undefined,
    });
  }, [serverAlignment, referencePitch, learnerPitch, targetRange]);

  const asrObservations = useMemo(() => {
    if (!serverAlignment?.reference || !transcribedText) return [];
    return buildAsrObservations({
      referenceWords: serverAlignment.reference.words,
      transcribedText,
    });
  }, [serverAlignment, transcribedText]);

  // Ground-truth pitch-accent scoring (dictionary-predicted shape, not a
  // reference recording) — only needs the learner's own alignment/pitch,
  // unlike every other server-alignment-derived observation source above.
  const pitchAccentObservations = useMemo(() => {
    if (!serverAlignment?.learner || !learnerPitch || !pitchAccentTargets.length) return [];
    return buildPitchAccentShapeObservations({
      learnerWords: serverAlignment.learner.words,
      learnerPitch,
      targets: pitchAccentTargets,
    });
  }, [serverAlignment, learnerPitch, pitchAccentTargets]);

  /** Learner's own measured per-mora H/L for each accent target, keyed by surface form — the second line under the dictionary row below (`classes` for the word, `following` for its attached particle). */
  const learnerPitchAccentShapes = useMemo(() => {
    const classes = new Map<string, MoraPitchClass[]>();
    const following = new Map<string, MoraPitchClass>();
    if (!serverAlignment?.learner || !learnerPitch || !pitchAccentTargets.length) {
      return { classes, following };
    }
    for (const shape of buildLearnerPitchAccentShapes({
      learnerWords: serverAlignment.learner.words,
      learnerPitch,
      targets: pitchAccentTargets,
    })) {
      classes.set(shape.surfaceForm, shape.classes);
      if (shape.followingClass) following.set(shape.surfaceForm, shape.followingClass);
    }
    return { classes, following };
  }, [serverAlignment, learnerPitch, pitchAccentTargets]);

  const primaryObservation = useMemo(
    () =>
      selectPrimaryObservation([
        ...observations,
        ...segmentObservations,
        ...pitchTimingObservations,
        ...acousticObservations,
        ...pitchAccentObservations,
        ...asrObservations,
      ]),
    [observations, segmentObservations, pitchTimingObservations, acousticObservations, pitchAccentObservations, asrObservations],
  );
  const hasComputedAnyObservations =
    observations.length > 0 ||
    segmentObservations.length > 0 ||
    pitchTimingObservations.length > 0 ||
    acousticObservations.length > 0 ||
    pitchAccentObservations.length > 0 ||
    asrObservations.length > 0;

  /**
   * Every candidate `selectPrimaryObservation` considered, ranked, not just
   * the winner — closes the one real gap flagged when Phase 9 scoped down
   * a separate debug view (docs/STATUS.md: "there's no single view of the
   * ranked candidate list before selectPrimaryObservation picks one").
   * Purely a view of already-computed data, no new analysis.
   */
  const rankedObservations = useMemo(
    () =>
      rankObservations([
        ...observations,
        ...segmentObservations,
        ...pitchTimingObservations,
        ...acousticObservations,
        ...pitchAccentObservations,
        ...asrObservations,
      ]),
    [observations, segmentObservations, pitchTimingObservations, acousticObservations, pitchAccentObservations, asrObservations],
  );

  // Once every source has settled (not just local analysis — the server
  // alignment/ASR calls too), save a lightweight trend summary for the
  // history view (Phase 9, Milestone 8). Redundant re-saves on later
  // renders are harmless (a single Dexie `put`, same key).
  const analysisSettled =
    !busy && serverAlignmentStatus !== 'idle' && serverAlignmentStatus !== 'loading' && asrSettled;
  useEffect(() => {
    if (!analysisSettled) return;
    const all = [
      ...observations,
      ...segmentObservations,
      ...pitchTimingObservations,
      ...acousticObservations,
      ...pitchAccentObservations,
      ...asrObservations,
    ];
    const { timingSeverity, pitchSeverity } = categorizeObservations(all);
    const primary = selectPrimaryObservation(all);
    // Per-word issues (currently only pitch-accent shape mismatches, which
    // tag themselves with `subject` = the surface form) — persisted so the
    // cross-attempt "weak words" signal on /progress can name specific
    // words to drill (`buildShadowingWeakWords`).
    const wordIssues = all
      .filter((obs) => obs.subject && (obs.severity ?? 0) > 0)
      .map((obs) => ({
        surfaceForm: obs.subject!,
        kind: obs.kind,
        severity: obs.severity ?? 0,
      }));
    void saveAttemptAnalysisSummary({
      id: attemptId,
      sentenceId,
      createdAt: attemptCreatedAt,
      timingSeverity,
      pitchSeverity,
      primaryIssueKind: primary?.kind,
      primaryIssueMessage: primary?.message,
      primaryIssueSeverity: primary?.severity,
      wordIssues: wordIssues.length > 0 ? wordIssues : undefined,
      phraseSnapshot: phrasePitch && !phrasePitch.learnerUnavailable ? toPhraseSnapshot(phrasePitch) : undefined,
      phraseSnapshotPitchVersion: PITCH_TRACK_VERSION,
    });

    // Bridge to the SRS: when the analysis actually produced signal (server
    // alignment succeeded) and both timing and pitch came back below
    // SHADOW_ENCOUNTER_MAX_SEVERITY, log one natural encounter on the
    // sentence's reading_in_context card. The computed read is what the
    // learner ends up checking anyway, and steadier than a self-rating;
    // the manual A/B "Better"/"Same" path on ShadowPage stays as the
    // fallback when the alignment service is unreachable. `recordShadowingEncounter`
    // no-ops without a reading_in_context card and dedupes per review cycle.
    if (
      serverAlignment?.learner &&
      timingSeverity < SHADOW_ENCOUNTER_MAX_SEVERITY &&
      pitchSeverity < SHADOW_ENCOUNTER_MAX_SEVERITY
    ) {
      void recordShadowingEncounter(sentenceId).then((recorded) => {
        if (recorded) setEncounterLogged(true);
      });
    }
    // Intentionally not depending on the observation arrays themselves —
    // they're new references every render; `analysisSettled` already
    // captures "the inputs that produce them have stopped changing".
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [analysisSettled, attemptId, sentenceId, attemptCreatedAt]);

  /**
   * Cross-recording comparison (docs/STATUS.md follow-up to Phase 9,
   * Milestone 8's per-sentence timing/pitch trend labels): those labels
   * compare category-level severity between consecutive attempts; this
   * compares the specific "Focus on this" issue instead, so a re-record can
   * say "that same thing is smaller now" or "a different issue took over,"
   * not just "timing: improving." Only computed once this attempt's own
   * analysis has settled, so it isn't shown against a still-loading primary.
   */
  const comparison = useMemo(() => {
    if (!analysisSettled || !previousSummary) return undefined;
    const previousPrimary: TimingObservation | undefined = previousSummary.primaryIssueKind
      ? {
          id: 'previous',
          kind: previousSummary.primaryIssueKind,
          message: previousSummary.primaryIssueMessage ?? '',
          confidence: 'medium',
          severity: previousSummary.primaryIssueSeverity,
        }
      : undefined;
    return compareObservations(previousPrimary, primaryObservation);
  }, [analysisSettled, previousSummary, primaryObservation]);

  return (
    <div className="stack">
      {primaryObservation ? (
        <div className="panel stack" aria-label="Focus on this">
          <strong>FOCUS ON THIS</strong>
          <p style={{ margin: 0 }}>{primaryObservation.message}</p>
          {comparison?.status === 'improved' ? (
            <p className="muted" style={{ margin: 0 }}>
              Closer than last time — still the same kind of thing, but the gap is smaller.
            </p>
          ) : comparison?.status === 'new_focus' ? (
            <p className="muted" style={{ margin: 0 }}>
              What stood out last time isn't showing up anymore.
            </p>
          ) : null}
          {primaryObservation.segment && onProposeSegment ? (
            <button
              type="button"
              className="primary"
              onClick={() =>
                onProposeSegment({
                  startMs: primaryObservation.segment!.startMs,
                  endMs: primaryObservation.segment!.endMs,
                })
              }
            >
              Practice this part
            </button>
          ) : null}
        </div>
      ) : hasComputedAnyObservations ? (
        <p className="muted">
          Nothing stands out this time.
          {comparison?.status === 'resolved'
            ? ' What stood out last time isn’t showing up anymore.'
            : ''}
        </p>
      ) : null}
      {encounterLogged ? (
        <p className="muted" style={{ margin: 0, fontSize: '0.85rem' }}>
          Close to the reference — logged as a natural encounter with this sentence, so
          its reading review is scheduled a little further out.
        </p>
      ) : null}
      {rankedObservations.length > 0 ? (
        <details onToggle={(event) => setAllObservationsOpen(event.currentTarget.open)}>
          <summary className="muted">All observations ({rankedObservations.length})</summary>
          {allObservationsOpen ? (
            <div className="stack" style={{ gap: '0.25rem' }}>
              {rankedObservations.map((observation) => (
                <div key={observation.id} className="row" style={{ justifyContent: 'space-between' }}>
                  <span>{observation.message}</span>
                  <span className="muted">
                    {observation.kind} · {observation.confidence}
                    {observation.severity !== undefined
                      ? ` · severity ${observation.severity.toFixed(2)}`
                      : ''}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </details>
      ) : null}
      <div className="row">
        {ALIGNMENT_MODES.map((value) => (
          <button
            key={value}
            type="button"
            className={mode === value ? 'primary' : undefined}
            aria-pressed={mode === value}
            onClick={() => setMode(value)}
          >
            {value}
          </button>
        ))}
      </div>
      <p className="muted">
        {mode === 'time-normalized'
          ? 'Time-normalized view compares contour shape. It does not mean your timing was correct.'
          : mode === 'onset-aligned'
            ? 'Onset-aligned view lines up detected speech starts.'
            : 'Original timing preserves real speed and pause differences.'}
      </p>
      {busy ? <p className="muted">Analyzing locally…</p> : null}
      {error ? <p className="muted">{error}</p> : null}
      {alignment ? (
        <>
          <PeakWaveform peaks={alignment.referencePeaks} label="Reference waveform" />
          <PeakWaveform peaks={alignment.learnerPeaks} label="Learner waveform" />
          <p className="muted" style={{ fontSize: '0.8em' }}>
            Silent lead-in and trail are trimmed from each waveform so the
            shapes line up; the offset and duration ratio below still use the
            full recordings.
          </p>
          <p className="muted">
            Offset {alignment.offsetSeconds.toFixed(2)}s · duration ratio{' '}
            {alignment.durationRatio.toFixed(2)} · confidence {alignment.confidence}
            {referencePlaybackRate && referencePlaybackRate !== 1
              ? ` · adjusted for ${referencePlaybackRate}× practice speed`
              : ''}
          </p>
          {spectrograms ? (
            <div className="stack" style={{ gap: '0.35rem' }}>
              <button
                type="button"
                aria-expanded={showSpectrogram}
                onClick={() => setShowSpectrogram((open) => !open)}
              >
                {showSpectrogram ? 'Hide spectrogram' : 'Show spectrogram'}
              </button>
              {showSpectrogram ? (
                <>
                  <SpectrogramCanvas
                    spectrogram={spectrograms.reference}
                    label="Reference"
                  />
                  <SpectrogramCanvas
                    spectrogram={spectrograms.learner}
                    label="Your attempt"
                  />
                  <p className="muted" style={{ fontSize: '0.8em' }}>
                    Time runs left→right, pitch/frequency bottom→top, brighter =
                    louder. The dark horizontal bands are vowel formants — their
                    height is roughly the vowel&rsquo;s &ldquo;colour&rdquo;. A
                    Japanese ら / ふ / つ / し that comes out as an English
                    substitute shows up as a differently-shaped burst or band
                    vs. the reference. Read it alongside the audio, not on its
                    own.
                  </p>
                </>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
      {serverAlignmentStatus === 'loading' ? (
        <p className="muted">Fetching server word timing…</p>
      ) : null}
      {serverAlignmentStatus === 'ready' && serverAlignment ? (
        <div className="stack">
          <strong>Word timing (server)</strong>
          {serverAlignment.reference ? (
            <WordTimingRow words={serverAlignment.reference.words} label="Reference word timing" />
          ) : null}
          {serverAlignment.learner ? (
            <WordTimingRow words={serverAlignment.learner.words} label="Learner word timing" />
          ) : null}
        </div>
      ) : null}
      {phrasePitch ? (
        <div className="panel">
          <PhrasePitchView
            result={phrasePitch}
            hasLearner={Boolean(serverAlignment?.learner && learnerPitch)}
            onReport={async (note) => {
              if (!serverAlignment?.reference || !referencePitch) return;
              await reportSyncIssue({
                note: note || 'Phrase pitch looks wrong',
                diagnosticsSnapshot: buildPhrasePitchSnapshot({
                  sentenceId,
                  attemptId,
                  japanese: transcript,
                  moraUnits,
                  result: phrasePitch,
                  reference: {
                    words: serverAlignment.reference.words,
                    pitch: referencePitch,
                    pitchOffsetSeconds: targetRange ? targetRange.startMs / 1000 : 0,
                  },
                  learner:
                    serverAlignment.learner && learnerPitch
                      ? { words: serverAlignment.learner.words, pitch: learnerPitch }
                      : undefined,
                }),
                conflictEntity: 'phrase_pitch',
                conflictRecordId: attemptId,
              });
            }}
          />
        </div>
      ) : null}
      {segmentObservations.length > 0 ? (
        <div className="stack">
          <strong>Segment timing</strong>
          {serverAlignment?.reference && serverAlignment.learner ? (
            <SegmentTimingChart
              reference={serverAlignment.reference}
              learner={serverAlignment.learner}
              observations={segmentObservations}
            />
          ) : null}
          <details>
            <summary className="muted">Details in words</summary>
            {segmentObservations.map((item) => (
              <article key={item.id} className="stack" style={{ gap: 0 }}>
                <strong>{item.confidence} confidence:</strong> {item.message}
                {item.detail ? <p className="muted">{item.detail}</p> : null}
              </article>
            ))}
          </details>
        </div>
      ) : null}
      {acousticObservations.length > 0 ? (
        <div className="stack">
          <strong>Sound quality (rough)</strong>
          {acousticObservations.map((item) => (
            <article key={item.id} className="stack" style={{ gap: 0 }}>
              <strong>{item.confidence} confidence:</strong> {item.message}
              {item.detail ? <p className="muted">{item.detail}</p> : null}
            </article>
          ))}
        </div>
      ) : null}
      {pitchTimingObservations.length > 0 ? (
        <div className="stack">
          <strong>Pitch movement</strong>
          {pitchTimingObservations.map((item) => (
            <article key={item.id} className="stack" style={{ gap: 0 }}>
              <strong>{item.confidence} confidence:</strong> {item.message}
              {item.detail ? <p className="muted">{item.detail}</p> : null}
            </article>
          ))}
        </div>
      ) : null}
      {pitchAccentTargets.length > 0 || pitchAccentObservations.length > 0 ? (
        <div className="stack">
          <strong>Pitch accent (dictionary)</strong>
          {pitchAccentTargets.length > 0 ? (
            <>
              <SentencePitchAccentRow
                japanese={transcript}
                targets={pitchAccentTargets}
                learnerClassesBySurface={
                  learnerPitchAccentShapes.classes.size > 0
                    ? learnerPitchAccentShapes.classes
                    : undefined
                }
                learnerFollowingBySurface={
                  learnerPitchAccentShapes.following.size > 0
                    ? learnerPitchAccentShapes.following
                    : undefined
                }
              />
              {learnerPitchAccentShapes.classes.size > 0 ? (
                <p className="muted" style={{ fontSize: '0.8em', margin: 0 }}>
                  Top line is the dictionary shape; the line below it is a rough
                  per-mora estimate from your recording. A red mark is a mora where
                  the two disagree; a <span className="jp">·</span> is a mora with
                  too little voiced sound to judge.
                </p>
              ) : null}
            </>
          ) : null}
          {pitchAccentObservations.map((item) => (
            <article key={item.id} className="stack" style={{ gap: 0 }}>
              <strong>{item.confidence} confidence:</strong> {item.message}
              {item.hint ? (
                <p style={{ margin: 0 }}>
                  <strong>Try this:</strong> {item.hint}
                </p>
              ) : null}
              {item.detail ? <p className="muted">{item.detail}</p> : null}
            </article>
          ))}
        </div>
      ) : null}
      {asrObservations.length > 0 ? (
        <div className="stack">
          <strong>Possible pronunciation differences</strong>
          {asrObservations.map((item) => (
            <article key={item.id} className="stack" style={{ gap: 0 }}>
              <strong>{item.confidence} confidence:</strong> {item.message}
              {item.detail ? <p className="muted">{item.detail}</p> : null}
            </article>
          ))}
        </div>
      ) : null}
      <div className="row">
        <button
          type="button"
          className={pitchMode === 'semitones' ? 'primary' : undefined}
          aria-pressed={pitchMode === 'semitones'}
          onClick={() => setPitchMode('semitones')}
        >
          Speaker-normalized
        </button>
        <button
          type="button"
          className={pitchMode === 'hz' ? 'primary' : undefined}
          aria-pressed={pitchMode === 'hz'}
          onClick={() => setPitchMode('hz')}
        >
          Hertz
        </button>
        <button
          type="button"
          className={pitchMode === 'raw' ? 'primary' : undefined}
          aria-pressed={pitchMode === 'raw'}
          onClick={() => setPitchMode('raw')}
        >
          Raw overlay
        </button>
      </div>
      {pitchMode === 'raw' ? (
        <RawPitchOverlay reference={referencePitch} learner={learnerPitch} />
      ) : (
        <>
          <PitchCanvas
            pitch={referencePitch}
            label="Reference pitch"
            mode={pitchMode}
            kana={referenceKanaTimeline}
            timeWindow={referencePitchWindow}
            valueRange={sharedPitchRange}
          />
          <PitchCanvas
            pitch={learnerPitch}
            label="Learner pitch"
            mode={pitchMode}
            dashed
            kana={learnerKanaTimeline}
            timeWindow={learnerPitchWindow}
            valueRange={sharedPitchRange}
          />
        </>
      )}
      {timingLane ? (
        <TimingLane lane={timingLane} matchSpeed={matchLaneSpeed} onMatchSpeedChange={setMatchLaneSpeed} />
      ) : null}
      {(referenceKanaTimeline?.length ?? 0) > 0 || (learnerKanaTimeline?.length ?? 0) > 0 ? (
        <p className="muted" style={{ fontSize: '0.8em', margin: 0 }}>
          Kana under each contour are placed from the server word alignment, so
          they mark roughly where each syllable falls — compare where your rises
          and falls sit against the reference&rsquo;s.
        </p>
      ) : null}
      <div className="stack">
        {observations.map((item) => (
          <article key={item.id} className="stack" style={{ gap: 0 }}>
            <strong>{item.confidence} confidence:</strong> {item.message}
            {item.detail ? <p className="muted">{item.detail}</p> : null}
          </article>
        ))}
      </div>
    </div>
  );
}
