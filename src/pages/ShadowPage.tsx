import { pickSentenceAudio } from '../lib/bookScoped';
import { useLiveQuery } from 'dexie-react-hooks';
import type { ReactNode } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';

import { AnalysisPanel } from '../components/AnalysisPanel';
import { LiveShadowWaveform } from '../components/LiveShadowWaveform';
import { ShadowSentenceHighLow } from '../components/SentenceHighLow';
import { ShadowSnoozeButtons } from '../components/ShadowSnoozeButtons';
import { LoopWindowControls, MAX_LOOP_GAP_MS, MAX_LOOP_LEAD_IN_MS } from '../components/LoopWindowControls';
import { NativePitchPractice } from '../components/NativePitchPractice';
import { ChunkChainPanel } from '../components/ChunkChainPanel';
import { PhraseShadowRating } from '../components/PhraseShadowRating';
import { ZoomedRangeEditor } from '../components/ZoomedRangeEditor';
import { ALIGNMENT_VERSION } from '../lib/analysisApi';
import { isPhraseRange, phraseCharRange } from '../lib/phraseShadow';
import { planChunkChain } from '../lib/chunkChain';
import { chainMasteredSentenceIds } from '../lib/chunkChainSession';
import { AttemptPitchGrid } from '../components/AttemptPitchGrid';
import { attemptsNeedingPhraseSnapshot, backfillPhraseSnapshots } from '../lib/backfillPhraseSnapshots';
import { ChapterReader } from '../components/ChapterReader';
import { SpeedControl } from '../components/SpeedControl';
import { SentenceAudioAdjuster } from '../components/SentenceAudioAdjuster';
import { SyncedShadowText } from '../components/SyncedShadowText';
import {
  deleteAttempt,
  deleteSentenceCascade,
  getDb,
  getSavedWordStatus,
  getStrengthKnownExpressions,
  listAttemptAnalysisSummariesForSentence,
  listAttemptsForSentence,
  rateAttempt,
  readSettings,
  recordShadowingEncounter,
  saveAttempt,
  setAttemptFavorite,
  suggestPhraseShadow,
  updateSettings,
} from '../db/repository';
import type { Attempt, AttemptRating, Sentence } from '../domain/types';
import { useShadowing } from '../hooks/useShadowing';
import { newWordSegments } from '../lib/newWordFurigana';
import { useReaderTextMode, type ReaderTextMode } from '../lib/readerTextMode';
import { getSentenceReadingForMora, segmentIntoMorae, type MoraUnit } from '../lib/mora';
import { buildHistoryDisplay } from '../lib/pronunciationHistory';
import {
  MAX_RECORDING_DURATION_MS,
  PlaybackCoordinator,
  RecordingService,
  calibrateMicrophone,
  type CalibrationResult,
  type TimeRangeMs,
} from '../lib/recording';

const RATINGS: { value: AttemptRating; label: string }[] = [
  { value: 'better', label: 'Better' },
  { value: 'same', label: 'Same' },
  { value: 'worse', label: 'Worse' },
  { value: 'unsure', label: 'Unsure' },
];

const EMPTY_KNOWN: ReadonlySet<string> = new Set();

/** The sentence in the reader's text mode, with the practised phrase highlighted. Falls back to plain when the reading doesn't line up. */
export function ShadowSentenceText({
  sentence,
  mode,
  known,
  highlight,
}: {
  sentence: Sentence;
  mode: ReaderTextMode;
  known: ReadonlySet<string>;
  highlight: { start: number; end: number } | null | undefined;
}) {
  const { japanese } = sentence;
  const mark = (start: number, end: number, body: ReactNode) =>
    highlight && start < highlight.end && end > highlight.start ? (
      <span className="pa-marked" data-testid="phrase-highlight">{body}</span>
    ) : (
      body
    );
  if (mode === 'furigana' || mode === 'new') {
    const segments = newWordSegments(japanese, sentence.inlineReading, sentence.vocabularySuggestions, mode === 'new' ? known : new Set());
    if (segments) {
      return (
        <span lang="ja">
          {segments.map((segment, index) => {
            const body =
              segment.kind === 'ruby' && segment.reading ? (
                <ruby>{segment.base}<rp>(</rp><rt>{segment.reading}</rt><rp>)</rp></ruby>
              ) : (
                segment.base
              );
            return <span key={index}>{mark(segment.start, segment.end, body)}</span>;
          })}
        </span>
      );
    }
  }
  if (mode === 'reading' && sentence.readingOnly) return <>{sentence.readingOnly}</>;
  if (highlight) {
    return (
      <>
        {japanese.slice(0, highlight.start)}
        <span className="pa-marked" data-testid="phrase-highlight">{japanese.slice(highlight.start, highlight.end)}</span>
        {japanese.slice(highlight.end)}
      </>
    );
  }
  return <>{japanese}</>;
}

const SHADOW_LAYOUT_KEY = 'satori-glossbook:shadow-layout';
/** Per-sentence contour wrap point (seconds per row), device-local: `{ [sentenceId]: seconds }`. */
const CONTOUR_WRAP_KEY = 'satori-glossbook:shadow-contour-wrap';
const CONTOUR_WRAP_OPTIONS = [2, 3, 4, 5, 6, 8] as const;
const DEFAULT_CONTOUR_WRAP_SECONDS = 5;
const PLAYHEAD_DELAY_KEY = 'satori-glossbook:shadow-playhead-delay-ms';
const PLAYHEAD_DELAY_OPTIONS_MS = [0, 40, 80, 120, 160, 180, 220, 260, 300, 350] as const;

/** Device-local override of the gold bar's delay; null = automatic (browser-reported output delay, else a default). */
function readPlayheadDelayMs(): number | null {
  try {
    const stored = localStorage.getItem(PLAYHEAD_DELAY_KEY);
    const value = Number(stored);
    return stored !== null && PLAYHEAD_DELAY_OPTIONS_MS.some((ms) => ms === value) ? value : null;
  } catch {
    return null;
  }
}
const CONTOUR_SCALE_KEY = 'satori-glossbook:shadow-contour-scale';

function readContourScale(): 'normalized' | 'raw' {
  try { return localStorage.getItem(CONTOUR_SCALE_KEY) === 'raw' ? 'raw' : 'normalized'; } catch { return 'normalized'; }
}
/** Pause between loop reps (ms), device-local and shared across sentences. */
const LOOP_GAP_KEY = 'satori-glossbook:shadow-loop-gap-ms';
const LOOP_LEAD_IN_KEY = 'satori-glossbook:shadow-loop-lead-in-ms';

function readLoopLeadIn(): number {
  try {
    const value = Number(localStorage.getItem(LOOP_LEAD_IN_KEY));
    return Number.isFinite(value) ? Math.min(MAX_LOOP_LEAD_IN_MS, Math.max(0, value)) : 0;
  } catch {
    return 0;
  }
}

/** "Get ready" countdown shown while the loop records its lead-in, before the native audio starts. */
function LeadInCountdown({ getRemainingMs }: { getRemainingMs: () => number }) {
  const [remaining, setRemaining] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setRemaining(getRemainingMs()), 100);
    return () => clearInterval(id);
  }, [getRemainingMs]);
  if (remaining <= 0) return null;
  return (
    <div className="muted" role="status" aria-live="off" style={{ fontSize: '1.1rem' }}>
      Starts in {(Math.ceil(remaining / 100) / 10).toFixed(1)}s…
    </div>
  );
}

function readLoopGap(): number {
  try {
    const value = Number(localStorage.getItem(LOOP_GAP_KEY));
    return Number.isFinite(value) ? Math.min(MAX_LOOP_GAP_MS, Math.max(0, value)) : 0;
  } catch { return 0; }
}

/** Stored 0 means the learner explicitly chose "Off"; no entry means the default. */
function readContourWrap(sentenceId: string): number | undefined {
  try {
    const value = (JSON.parse(localStorage.getItem(CONTOUR_WRAP_KEY) ?? '{}') as Record<string, unknown>)[sentenceId];
    if (value === 0) return undefined;
    return typeof value === 'number' && value > 0 ? value : DEFAULT_CONTOUR_WRAP_SECONDS;
  } catch { return DEFAULT_CONTOUR_WRAP_SECONDS; }
}

function writeContourWrap(sentenceId: string, seconds: number | undefined) {
  try {
    const all = JSON.parse(localStorage.getItem(CONTOUR_WRAP_KEY) ?? '{}') as Record<string, number>;
    all[sentenceId] = seconds ?? 0;
    localStorage.setItem(CONTOUR_WRAP_KEY, JSON.stringify(all));
  } catch { /* storage unavailable */ }
}

function formatDuration(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

type ShadowMode = 'sentence' | 'phrase' | 'chain';
const SHADOW_MODES: { value: ShadowMode; label: string; hint: string }[] = [
  { value: 'sentence', label: 'Full sentence', hint: 'Shadow the whole sentence' },
  { value: 'phrase', label: 'Phrase', hint: 'Shadow one phrase, then rate it' },
  { value: 'chain', label: 'Chain', hint: 'Build up the sentence in growing chunks' },
];

export function ShadowPage() {
  const { bookId = '', sentenceId = '' } = useParams();
  return <ShadowWorkspace bookId={bookId} sentenceId={sentenceId} />;
}

/**
 * The shadowing practice surface: close-shadow loop, recording, pitch contour and attempt analysis.
 * `ShadowPage` is the whole page; `embedded` (the reader's docked Shadowing tool) drops the page chrome
 * — book title, layout switch, chapter transcript, back and delete controls — because the reader already
 * shows the sentence and owns navigation. The practice logic and iOS gesture-gated audio setup are shared.
 */
export function ShadowWorkspace({
  bookId,
  sentenceId,
  embedded = false,
  visitId,
  focusSurface,
  fromSessionStep = false,
  onSnoozed,
}: {
  bookId: string;
  sentenceId: string;
  embedded?: boolean;
  /** The reader's visit for this tool, so phrase ratings log under it (and count as taking a follow-up offer). */
  visitId?: string;
  /** A word (its surface form in this sentence) the learner tapped in the reader: the suggested phrase is that word's, and is applied on open. */
  focusSurface?: string;
  /** Opened from a daily-plan shadowing step: while sentence shadowing is paused, a chunk chain starts on open when the clip plans one. */
  fromSessionStep?: boolean;
  /** Called after a snooze; defaults to going back a page. */
  onSnoozed?: () => void;
}) {
  const navigate = useNavigate();
  const [confirmDeleteSentence, setConfirmDeleteSentence] = useState(false);
  const shadowing = useShadowing();
  const { stopComparison, cancelRecording, updateShadowLoop } = shadowing;

  const [pendingAttempt, setPendingAttempt] = useState<
    { blob: Blob; durationMs: number } | null
  >(null);
  const [pendingUrl, setPendingUrl] = useState<string | null>(null);
  const [referenceUrl, setReferenceUrl] = useState<string | null>(null);
  const [activeAttemptId, setActiveAttemptId] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [speed, setSpeed] = useState(1);
  const [targetRange, setTargetRange] = useState<TimeRangeMs | null>(null);
  /** Loop-window sliders only: bounds the close-shadow loop, never attempt analysis/compare. */
  const [loopWindow, setLoopWindow] = useState<TimeRangeMs | null>(null);
  const [isLoopingTarget, setIsLoopingTarget] = useState(false);
  const [calibrating, setCalibrating] = useState(false);
  const [calibration, setCalibration] = useState<CalibrationResult | null>(null);
  const [calibrationError, setCalibrationError] = useState<string | null>(null);
  const [analyzingAttemptId, setAnalyzingAttemptId] = useState<string | null>(null);
  const [chapterMode, setChapterMode] = useState(() => {
    try { return localStorage.getItem(SHADOW_LAYOUT_KEY) !== 'original'; } catch { return true; }
  });
  function changeLayout(chapter: boolean) {
    setChapterMode(chapter);
    try { localStorage.setItem(SHADOW_LAYOUT_KEY, chapter ? 'chapter' : 'original'); } catch { /* storage unavailable */ }
  }
  const [hideTranscript, setHideTranscript] = useState(false);
  const [wrapSeconds, setWrapSeconds] = useState<number | undefined>(() => readContourWrap(sentenceId));
  useEffect(() => { setWrapSeconds(readContourWrap(sentenceId)); }, [sentenceId]);
  function changeWrapSeconds(seconds: number | undefined) {
    setWrapSeconds(seconds);
    writeContourWrap(sentenceId, seconds);
  }
  const [contourScale, setContourScale] = useState<'normalized' | 'raw'>(readContourScale);
  function changeContourScale(scale: 'normalized' | 'raw') {
    setContourScale(scale);
    try { localStorage.setItem(CONTOUR_SCALE_KEY, scale); } catch { /* storage unavailable */ }
  }
  const [playheadDelayMs, setPlayheadDelayMs] = useState<number | null>(readPlayheadDelayMs);
  function changePlayheadDelay(ms: number | null) {
    setPlayheadDelayMs(ms);
    try {
      if (ms === null) localStorage.removeItem(PLAYHEAD_DELAY_KEY);
      else localStorage.setItem(PLAYHEAD_DELAY_KEY, String(ms));
    } catch { /* storage unavailable */ }
  }
  const [showMeaningInstead, setShowMeaningInstead] = useState(false);
  const [draftNotes, setDraftNotes] = useState('');
  const [referenceError, setReferenceError] = useState<string | null>(null);
  const [shadowEncounterNote, setShadowEncounterNote] = useState(false);
  const referenceRepairAttempted = useRef(false);

  // Close-shadow hands-free rep loop.
  const [isLoopingReps, setIsLoopingReps] = useState(false);
  const [repCount, setRepCount] = useState(0);
  const [loopGapMs, setLoopGapMs] = useState(readLoopGap);
  function changeLoopGap(ms: number) {
    setLoopGapMs(ms);
    try { localStorage.setItem(LOOP_GAP_KEY, String(ms)); } catch { /* storage unavailable */ }
  }
  const [loopLeadInMs, setLoopLeadInMs] = useState(readLoopLeadIn);
  function changeLoopLeadIn(ms: number) {
    setLoopLeadInMs(ms);
    try { localStorage.setItem(LOOP_LEAD_IN_KEY, String(ms)); } catch { /* storage unavailable */ }
  }
  const [ephemeralTake, setEphemeralTake] = useState<{ blob: Blob; durationMs: number } | null>(
    null,
  );
  const [ephemeralUrl, setEphemeralUrl] = useState<string | null>(null);
  /** True from loop start until its final stopped-take has been consumed as an ephemeral rep. */
  const loopEngagedRef = useRef(false);

  const referenceAudioRef = useRef<HTMLAudioElement | null>(null);
  const attemptAudioRef = useRef<HTMLAudioElement | null>(null);
  const ephemeralAudioRef = useRef<HTMLAudioElement | null>(null);
  const compareAudioARef = useRef<HTMLAudioElement | null>(null);
  const compareAudioBRef = useRef<HTMLAudioElement | null>(null);
  const [comparingAttempts, setComparingAttempts] = useState(false);
  const [snapshotBackfill, setSnapshotBackfill] = useState<
    { running: true; done: number; total: number } | { running: false; message: string } | null
  >(null);
  const targetLoopCoordinator = useRef(new PlaybackCoordinator());
  // Scroll target for "Practice this part" (AnalysisPanel, down in the
  // Past-attempts list) — it only sets targetRange, which renders the
  // Target/Loop-target controls up here in the reference player. Without a
  // scroll, clicking it looks like it did nothing.
  const targetControlsRef = useRef<HTMLDivElement | null>(null);

  const quietMode = useLiveQuery(async () => (await readSettings()).quietMode ?? false, []);
  const shadowingNote = useLiveQuery(async () => (await readSettings()).shadowingNote?.trim() ?? '', []);

  const data = useLiveQuery(async () => {
    const db = getDb();
    const [book, sentence, sentenceAudio, attempts, analysisSummaries] = await Promise.all([
      db.books.get(bookId),
      db.sentences.get(sentenceId),
      db.sentenceAudio.where('sentenceId').equals(sentenceId).toArray(),
      listAttemptsForSentence(sentenceId),
      listAttemptAnalysisSummariesForSentence(sentenceId),
    ]);
    const matchingSourceId = book?.sourceKey?.startsWith('shadowing:')
      ? book.sourceKey.slice('shadowing:'.length)
      : undefined;
    const referenceAudio = pickSentenceAudio(sentenceAudio, bookId, matchingSourceId);
    return { book, sentence, referenceAudio, attempts, analysisSummaries };
  }, [bookId, sentenceId]);

  /**
   * The clip's own hand-corrected trim (`NativeAudioButton`'s "Adjust" editor,
   * elsewhere), when the learner hasn't marked a narrower target range here —
   * without it every rep of the close-shadow loop replays any room tone/bleed
   * at the reference clip's own edges.
   */
  const referenceTrimRange: TimeRangeMs | null =
    data?.referenceAudio?.trimStartMs != null && data?.referenceAudio?.trimEndMs != null
      ? { startMs: data.referenceAudio.trimStartMs, endMs: data.referenceAudio.trimEndMs }
      : null;

  /** Valid loop-point range (both marks set, end after start), else the clip's own trim, else null. */
  const loopRange =
    (loopWindow && loopWindow.endMs > loopWindow.startMs ? loopWindow : null) ??
    (targetRange && targetRange.endMs > targetRange.startMs ? targetRange : null) ??
    referenceTrimRange;

  /** The span a phrase shadow is rated against: the Loop window sliders when narrowed, else the marked target. */
  const phraseRange =
    (loopWindow && loopWindow.endMs > loopWindow.startMs ? loopWindow : null) ??
    (targetRange && targetRange.endMs > targetRange.startMs ? targetRange : null);

  // Pick up recordings that finished either by the Stop button or by hitting
  // the max-duration auto-stop. A just-ended rep loop also lands a final take
  // in `shadowing.lastRecording` — route that to the ephemeral take, not the
  // save/discard pending-attempt slot.
  useEffect(() => {
    if (shadowing.status !== 'stopped' || !shadowing.lastRecording) return;
    if (loopEngagedRef.current) {
      loopEngagedRef.current = false;
      setEphemeralTake(shadowing.lastRecording);
      return;
    }
    setPendingAttempt(shadowing.lastRecording);
  }, [shadowing.status, shadowing.lastRecording]);

  useEffect(() => {
    if (!pendingAttempt) {
      setPendingUrl(null);
      return;
    }
    const url = URL.createObjectURL(pendingAttempt.blob);
    setPendingUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [pendingAttempt]);

  useEffect(() => {
    if (!ephemeralTake) {
      setEphemeralUrl(null);
      return;
    }
    const url = URL.createObjectURL(ephemeralTake.blob);
    setEphemeralUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [ephemeralTake]);

  // Some browsers (Safari) don't reliably pick up a same-element `src` swap
  // without an explicit `load()`, so a stale rep can keep playing after the
  // next one lands. One render after the `src` prop commits.
  useEffect(() => {
    ephemeralAudioRef.current?.load();
  }, [ephemeralUrl]);

  useEffect(() => {
    if (!data?.referenceAudio) {
      setReferenceUrl(null);
      return;
    }
    const url = URL.createObjectURL(data.referenceAudio.blob);
    setReferenceUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [data?.referenceAudio]);

  useEffect(() => {
    setPendingAttempt(null);
    setDraftNotes('');
    setTargetRange(null);
    setLoopWindow(null);
    setAnalyzingAttemptId(null);
    setReferenceError(null);
    setEphemeralTake(null);
    setIsLoopingReps(false);
    setRepCount(0);
    loopEngagedRef.current = false;
    referenceRepairAttempted.current = false;
  }, [sentenceId]);

  /**
   * Safari's IndexedDB occasionally hands back a reference-audio Blob that
   * fails to play (WebKitBlobResource error) even though it looks intact
   * locally. One retry after refetching the clip from Supabase Storage
   * recovers from that without a full book re-import; `db.sentenceAudio`
   * updating retriggers the liveQuery above and swaps in a fresh
   * `referenceUrl` automatically.
   */
  function handleReferenceAudioError() {
    const audioId = data?.referenceAudio?.id;
    if (referenceRepairAttempted.current || !audioId) return;
    referenceRepairAttempted.current = true;
    void (async () => {
      const { repairSentenceAudio } = await import('../sync/audioSync');
      const freshBlob = await repairSentenceAudio(audioId);
      if (!freshBlob) {
        setReferenceError(
          'Could not play this recording on this device. Try re-importing the book.',
        );
      }
    })();
  }

  useEffect(() => {
    if (!referenceAudioRef.current) return;
    referenceAudioRef.current.playbackRate = speed;
    referenceAudioRef.current.preservesPitch = true;
  }, [speed, referenceUrl]);

  // Keep an in-flight rep loop in sync with the live "Playback speed" and
  // "Mark start / Mark end" controls — no stop/restart (which would re-run
  // the gesture-gated audio setup and drop a beat).
  useEffect(() => {
    if (isLoopingReps) updateShadowLoop({ playbackRate: speed });
  }, [speed, isLoopingReps, updateShadowLoop]);

  useEffect(() => {
    if (isLoopingReps) updateShadowLoop({ range: loopRange });
  }, [loopRange, isLoopingReps, updateShadowLoop]);

  useEffect(() => {
    if (isLoopingReps) updateShadowLoop({ gapMs: loopGapMs });
  }, [loopGapMs, isLoopingReps, updateShadowLoop]);

  useEffect(() => {
    if (isLoopingReps) updateShadowLoop({ leadInMs: loopLeadInMs });
  }, [loopLeadInMs, isLoopingReps, updateShadowLoop]);

  // If the loop's mic/audio setup fails, drop back out of the loop UI.
  useEffect(() => {
    if (isLoopingReps && shadowing.status === 'idle' && shadowing.error) {
      loopEngagedRef.current = false;
      setIsLoopingReps(false);
      setRepCount(0);
    }
  }, [isLoopingReps, shadowing.status, shadowing.error]);

  // Stop any in-flight recording/comparison/loop when leaving this sentence.
  useEffect(
    () => () => {
      stopComparison();
      cancelRecording();
      targetLoopCoordinator.current.cancel();
    },
    [sentenceId, stopComparison, cancelRecording],
  );

  const moraUnits = useMemo<MoraUnit[]>(() => {
    const sentence = data?.sentence;
    if (!sentence) return [];
    const chunks = getSentenceReadingForMora(sentence);
    return chunks ? segmentIntoMorae(chunks) : [];
  }, [data?.sentence]);

  /** The sentence whose suggested phrase was already preset, so a later alignment refresh doesn't move a range being fine-tuned. */
  const focusAppliedRef = useRef<string | null>(null);
  /** undefined while loading: the preset waits for it so a phrase-mode pane isn't preset late or never. */
  const sentenceShadowingPaused = useLiveQuery(async () => (await readSettings()).sentenceShadowingPaused ?? false, []);
  const [editingPhrase, setEditingPhrase] = useState(false);
  /**
   * Which kind of shadowing this pane is doing; each owns its own loop range and controls, so they can't overwrite
   * one another. Picked automatically on open (tapped word → phrase; paused sentence shadowing → chain from the daily
   * plan, else phrase) until the learner chooses.
   */
  const [mode, setMode] = useState<ShadowMode>(focusSurface ? 'phrase' : 'sentence');
  const modePickedRef = useRef(false);
  function selectMode(next: ShadowMode) {
    if (next === mode) return;
    modePickedRef.current = true;
    targetLoopCoordinator.current.cancel();
    setIsLoopingTarget(false);
    setEditingPhrase(false);
    setLoopWindow(null);
    setTargetRange(null);
    focusAppliedRef.current = null;
    setMode(next);
  }
  // A phrase worth shadowing (the weakest word's span, widened), offered as one tap; computed once per clip.
  const [suggestedPhrase, setSuggestedPhrase] = useState<
    { startMs: number; endMs: number; text: string; wordLabel: string } | null
  >(null);
  const suggestionAudioId = data?.referenceAudio?.id;
  const suggestionDurationMs = data?.referenceAudio?.durationMs ?? 0;
  // The pane computes and caches the alignment itself (pitch chart / synced text), usually after this first runs:
  // watching the cache row lets the suggestion appear as soon as it lands instead of on the next visit.
  const referenceAlignment = useLiveQuery(
    async () => (suggestionAudioId ? (await getDb().referenceAlignments.get(suggestionAudioId)) ?? null : null),
    [suggestionAudioId],
  );
  const alignmentComputedAt = referenceAlignment?.computedAt ?? null;
  const sentenceForChain = data?.sentence;
  // Once the clip's alignment is cached, a sentence that can't plan a chain opens as a single phrase instead.
  const chainPlannable = useMemo(
    () => (sentenceForChain && referenceAlignment ? !planChunkChain(sentenceForChain, referenceAlignment.result.words).rejection : null),
    [sentenceForChain, referenceAlignment],
  );
  /** undefined while loading. A sentence whose chain was finished well a couple of times graduates to full-sentence shadowing even while it's paused. */
  const chainGraduated = useLiveQuery(
    async () =>
      chainMasteredSentenceIds(
        await getDb().sentenceLearningEvents.where('sentenceId').equals(sentenceId).toArray(),
      ).has(sentenceId),
    [sentenceId],
  );
  useEffect(() => {
    if (modePickedRef.current || focusSurface || sentenceShadowingPaused !== true || chainGraduated === undefined) return;
    if (chainGraduated) {
      setMode('sentence');
      return;
    }
    setMode(fromSessionStep && chainPlannable !== false ? 'chain' : 'phrase');
  }, [focusSurface, fromSessionStep, sentenceShadowingPaused, chainPlannable, chainGraduated]);
  /** The phrase being shadowed (the marked span), shown highlighted in the sentence and the H/L strip. */
  const highlightRange = phraseRange && isPhraseRange(phraseRange, suggestionDurationMs) ? phraseRange : null;
  const highlightStartMs = highlightRange?.startMs;
  const highlightEndMs = highlightRange?.endMs;
  const sentenceJapanese = data?.sentence?.japanese;
  const highlightChars = useMemo(
    () =>
      highlightStartMs !== undefined &&
      highlightEndMs !== undefined &&
      referenceAlignment &&
      referenceAlignment.alignmentVersion === ALIGNMENT_VERSION &&
      sentenceJapanese
        ? phraseCharRange(referenceAlignment.result.words, sentenceJapanese, { startMs: highlightStartMs, endMs: highlightEndMs })
        : null,
    [highlightStartMs, highlightEndMs, referenceAlignment, sentenceJapanese],
  );
  useEffect(() => {
    setSuggestedPhrase(null);
    if (!suggestionAudioId || suggestionDurationMs <= 0 || !alignmentComputedAt) return;
    let cancelled = false;
    void suggestPhraseShadow({
      sentenceId,
      sentenceAudioId: suggestionAudioId,
      clipDurationMs: suggestionDurationMs,
      surfaceForm: focusSurface,
    })
      .then((suggestion) => {
        if (cancelled) return;
        setSuggestedPhrase(suggestion);
      })
      .catch(() => { /* a missing suggestion just hides the offer */ });
    return () => { cancelled = true; };
  }, [sentenceId, suggestionAudioId, suggestionDurationMs, alignmentComputedAt, focusSurface]);
  // Phrase mode: preset the loop to the estimated phrase once per sentence/mode entry, ready to fine-tune, unless a
  // range is already set.
  useEffect(() => {
    if (mode !== 'phrase' || !suggestedPhrase || focusAppliedRef.current === sentenceId) return;
    focusAppliedRef.current = sentenceId;
    const range = { startMs: suggestedPhrase.startMs, endMs: suggestedPhrase.endMs };
    setLoopWindow((prev) => prev ?? range);
    setTargetRange((prev) => prev ?? range);
  }, [mode, suggestedPhrase, sentenceId]);

  // The shadowed sentence follows the reader's text mode (rail button): furigana on new words, plain, furigana or reading-only.
  const textMode = useReaderTextMode();
  const knownExpressions = useLiveQuery(
    async () => {
      if (textMode !== 'new' || !data?.sentence) return new Set<string>();
      const expressions = data.sentence.vocabularySuggestions.map((span) => span.expression);
      const [status, byStrength] = await Promise.all([getSavedWordStatus(expressions, { skipStrength: true }), getStrengthKnownExpressions(expressions)]);
      return new Set([...status.knownExpressions, ...byStrength]);
    },
    [textMode, data?.sentence],
  );

  if (!data?.sentence) return <p className="muted">Loading…</p>;

  const { book, sentence, referenceAudio, attempts, analysisSummaries } = data;
  const historyByAttemptId = new Map(
    buildHistoryDisplay(analysisSummaries).map((entry) => [entry.summary.id, entry]),
  );
  const pendingSnapshots = attemptsNeedingPhraseSnapshot(attempts, analysisSummaries);

  async function handleSave() {
    if (!pendingAttempt) return;
    setSaveError(null);
    try {
      await saveAttempt({
        sentenceId,
        blob: pendingAttempt.blob,
        mimeType: RecordingService.supportedMimeType() ?? pendingAttempt.blob.type,
        durationMs: pendingAttempt.durationMs,
        notes: draftNotes.trim() || undefined,
        referencePlaybackRate: speed,
      });
      setPendingAttempt(null);
      setDraftNotes('');
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Unable to save attempt.');
    }
  }

  async function handleAlternate(attempt: Attempt) {
    if (!referenceAudioRef.current || !attemptAudioRef.current) return;
    targetLoopCoordinator.current.cancel();
    const attemptUrl = URL.createObjectURL(attempt.blob);
    attemptAudioRef.current.src = attemptUrl;
    setActiveAttemptId(attempt.id);
    try {
      await shadowing.playAlternate(
        referenceAudioRef.current,
        attemptAudioRef.current,
        attempt.id,
        speed,
        targetRange ?? referenceTrimRange ?? undefined,
      );
    } finally {
      URL.revokeObjectURL(attemptUrl);
      setActiveAttemptId(null);
    }
  }

  async function handleBackfillSnapshots(pending: Attempt[]) {
    if (!referenceAudio) return;
    setSnapshotBackfill({ running: true, done: 0, total: pending.length });
    try {
      const outcome = await backfillPhraseSnapshots({
        transcript: sentence.japanese,
        referenceAudioId: referenceAudio.id,
        referenceBlob: referenceAudio.blob,
        attempts: pending,
        onProgress: (done, total) => setSnapshotBackfill({ running: true, done, total }),
      });
      setSnapshotBackfill({
        running: false,
        message:
          outcome.skipped > 0
            ? `Added ${outcome.saved}; ${outcome.skipped} could not be compared (alignment service unreachable, or the recording didn’t line up with the native).`
            : `Added ${outcome.saved}.`,
      });
    } catch (error) {
      setSnapshotBackfill({ running: false, message: error instanceof Error ? error.message : 'Backfill failed.' });
    }
  }

  async function handleCompareAttempts(firstId: string, secondId: string) {
    const first = attempts.find((a) => a.id === firstId);
    const second = attempts.find((a) => a.id === secondId);
    const elA = compareAudioARef.current;
    const elB = compareAudioBRef.current;
    if (!first || !second || !elA || !elB) return;
    targetLoopCoordinator.current.cancel();
    const urlA = URL.createObjectURL(first.blob);
    const urlB = URL.createObjectURL(second.blob);
    elA.src = urlA;
    elB.src = urlB;
    setComparingAttempts(true);
    try {
      // iOS only lets an element play from a timer after it has played inside the tap, so unlock B silently now.
      elB.muted = true;
      await elB.play().catch(() => undefined);
      elB.pause();
      elB.currentTime = 0;
      elB.muted = false;
      await shadowing.playAlternate(elA, elB, `${firstId}:${secondId}`, speed);
    } finally {
      URL.revokeObjectURL(urlA);
      URL.revokeObjectURL(urlB);
      setComparingAttempts(false);
    }
  }

  async function handleDualEar(attempt: Attempt) {
    if (!referenceAudio) return;
    targetLoopCoordinator.current.cancel();
    setActiveAttemptId(attempt.id);
    try {
      await shadowing.playDualEar(referenceAudio.blob, attempt.blob, attempt.id, {
        playbackRate: speed,
        referenceRange: targetRange ?? referenceTrimRange ?? undefined,
      });
    } finally {
      setActiveAttemptId(null);
    }
  }

  function handleMarkStart() {
    const audio = referenceAudioRef.current;
    if (!audio) return;
    const startMs = Math.round(audio.currentTime * 1000);
    setTargetRange((prev) => ({ startMs, endMs: prev?.endMs ?? startMs }));
  }

  function handleMarkEnd() {
    const audio = referenceAudioRef.current;
    if (!audio) return;
    const endMs = Math.round(audio.currentTime * 1000);
    setTargetRange((prev) => ({ startMs: prev?.startMs ?? 0, endMs }));
  }

  function handlePracticeSegment(range: TimeRangeMs) {
    setTargetRange(range);
    targetControlsRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  }

  function handleClearTarget() {
    targetLoopCoordinator.current.cancel();
    setTargetRange(null);
  }

  async function handleToggleTargetLoop() {
    if (isLoopingTarget) {
      targetLoopCoordinator.current.cancel();
      return;
    }
    if (!targetRange || !referenceAudioRef.current) return;
    stopComparison();
    setIsLoopingTarget(true);
    try {
      await targetLoopCoordinator.current.loopRange(
        referenceAudioRef.current,
        targetRange,
        speed,
      );
    } catch (error) {
      console.error('Target loop playback failed to start.', error);
    } finally {
      setIsLoopingTarget(false);
    }
  }

  function handleToggleRepLoop() {
    if (isLoopingReps) {
      setIsLoopingReps(false);
      setRepCount(0);
      shadowing.stopShadowLoop();
      return;
    }
    if (!referenceAudio) return;
    stopComparison();
    setEphemeralTake(null);
    loopEngagedRef.current = true;
    setIsLoopingReps(true);
    setRepCount(1);
    void shadowing.startShadowLoop(referenceAudio.blob, {
      playbackRate: speed,
      range: loopRange,
      gapMs: loopGapMs,
      leadInMs: loopLeadInMs,
      onRep: (take) => {
        setEphemeralTake(take);
        setRepCount((n) => n + 1);
      },
    });
  }

  async function handleHearEphemeral() {
    if (!ephemeralAudioRef.current) return;
    try {
      await ephemeralAudioRef.current.play();
    } catch {
      // best-effort playback
    }
  }

  async function handleCompareEphemeral() {
    const reference = referenceAudioRef.current;
    const learner = ephemeralAudioRef.current;
    if (!reference || !learner) return;
    await shadowing.playAlternate(
      reference,
      learner,
      'ephemeral-take',
      speed,
      targetRange ?? undefined,
    );
  }

  async function handleCalibrate() {
    setCalibrating(true);
    setCalibrationError(null);
    try {
      setCalibration(await calibrateMicrophone());
    } catch (error) {
      setCalibrationError(
        error instanceof Error ? error.message : 'Unable to calibrate microphone.',
      );
    } finally {
      setCalibrating(false);
    }
  }

  async function handleDelete(attemptId: string) {
    const ok = window.confirm(
      'Delete this shadowing attempt? This cannot be undone.',
    );
    if (!ok) return;
    if (activeAttemptId === attemptId) shadowing.stopComparison();
    await deleteAttempt(attemptId);
  }

  async function handleRate(attemptId: string, rating: AttemptRating) {
    await rateAttempt(attemptId, rating);
    // A close shadow of the whole sentence is evidence the learner can read
    // and parse it — feed it to the SRS as one natural encounter on the
    // sentence's reading_in_context card (no-ops when that card doesn't
    // exist yet or an encounter was already counted this cycle).
    if (rating === 'better' || rating === 'same') {
      const recorded = await recordShadowingEncounter(sentenceId);
      setShadowEncounterNote(recorded !== null);
    }
  }

  const isRecording = shadowing.status === 'recording';
  const isRequestingMic = shadowing.status === 'requesting-mic';
  const loopBusy = isLoopingReps || isRequestingMic;

  const transcriptNode = (
    hideTranscript ? (
                <div className="muted" style={{ flex: 1 }}>
                  Audio-only practice
                </div>
              ) : showMeaningInstead && sentence.translation ? (
                <div style={{ flex: 1 }}>{sentence.translation}</div>
              ) : (
                <SyncedShadowText
                  audioRef={referenceAudioRef}
                  referenceAudio={referenceAudio}
                  japanese={sentence.japanese}
                  moraUnits={moraUnits}
                  sentenceId={sentence.id}
                  showDictionaryPitch={false}
                  recordingElapsedMs={
                    isRecording && !isLoopingReps ? shadowing.recordingElapsedMs : undefined
                  }
                  recordingSpeed={speed}
                  wrapSeconds={wrapSeconds}
                />
              )
  );

  const compareActive = shadowing.comparison?.attemptId === 'ephemeral-take';
  const canHearTake = Boolean(ephemeralUrl) && !isLoopingReps;
  const practiceBar = (
    <div className="stack" style={{ gap: '0.4rem' }}>
      <div className="gloss-rail gloss-rail--row" role="toolbar" aria-label="Shadow practice controls">
      {referenceAudio ? (
        <>
          <button type="button" className="icon-button" aria-pressed={isLoopingReps}
            aria-label={isLoopingReps ? 'Stop shadow loop' : 'Loop shadow reps (hands-free)'}
            title={isLoopingReps ? 'Stop shadow loop' : 'Loop shadow reps (hands-free)'}
            disabled={!isLoopingReps && (isRecording || isRequestingMic)}
            onClick={handleToggleRepLoop}>{isLoopingReps ? '⏹' : '🔁'}</button>
          <button type="button" className="icon-button"
            aria-label="Hear that back" title="Hear that back"
            disabled={!canHearTake} onClick={() => void handleHearEphemeral()}>🎧</button>
          <button type="button" className="icon-button" aria-pressed={compareActive}
            aria-label="Compare to native" title="Compare to native"
            disabled={!canHearTake || Boolean(shadowing.comparison)}
            onClick={() => void handleCompareEphemeral()}>⚖️</button>
        </>
      ) : null}
      <button type="button" className={`icon-button${isRecording && !isLoopingReps ? ' danger' : ''}`}
        aria-pressed={isRecording && !isLoopingReps}
        aria-label={isRecording && !isLoopingReps ? 'Stop recording' : 'Record attempt'}
        title={isRecording && !isLoopingReps ? 'Stop recording' : 'Record attempt'}
        disabled={isRecording && !isLoopingReps ? false : loopBusy}
        onClick={() => (isRecording ? void shadowing.stopRecording() : void shadowing.startRecording())}>
        {isRecording && !isLoopingReps ? '⏺' : isRequestingMic && !isLoopingReps ? '…' : '🎙'}
      </button>
      {isLoopingReps ? <span className="muted">Rep {repCount}</span> : null}
      {isRecording && !isLoopingReps ? (
        <span className="muted">
          {Math.ceil(shadowing.recordingElapsedMs / 1000)}s / {Math.round(MAX_RECORDING_DURATION_MS / 1000)}s
        </span>
      ) : null}
      </div>
      {referenceAudio && referenceAudio.durationMs > 0 ? (
        <div className="row" role="group" aria-label="Shadowing mode" style={{ gap: '0.3rem', flexWrap: 'wrap' }}>
          {SHADOW_MODES.map((option) => (
            <button
              key={option.value}
              type="button"
              className={mode === option.value ? undefined : 'ghost'}
              aria-pressed={mode === option.value}
              disabled={isLoopingReps || isRecording}
              title={option.hint}
              onClick={() => selectMode(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
      ) : null}
      {referenceAudio && referenceAudio.durationMs > 0 ? (
        <LoopWindowControls
          durationMs={referenceAudio.durationMs}
          range={loopRange ?? { startMs: 0, endMs: referenceAudio.durationMs }}
          gapMs={loopGapMs}
          leadInMs={loopLeadInMs}
          onRangeChange={setLoopWindow}
          onGapChange={changeLoopGap}
          onLeadInChange={changeLoopLeadIn}
          onReset={() => setLoopWindow(null)}
          speed={speed}
          onSpeedChange={setSpeed}
        />
      ) : null}
      {referenceAudio && referenceAudio.durationMs > 0 && mode === 'chain' ? (
        <ChunkChainPanel
          bookId={bookId}
          sentenceId={sentenceId}
          sentenceAudioId={referenceAudio.id}
          visitId={visitId}
          autoStart={!modePickedRef.current}
          onRange={(range) => {
            // A rung is a loop target like any marked phrase: the pane's own controls shadow it.
            targetLoopCoordinator.current.cancel();
            setIsLoopingTarget(false);
            setLoopWindow(range);
            setTargetRange(range);
          }}
        />
      ) : null}
      {referenceAudio && referenceAudio.durationMs > 0 && mode === 'phrase' ? (
        editingPhrase ? (
          <ZoomedRangeEditor
            blob={referenceAudio.blob}
            audioId={referenceAudio.id}
            value={phraseRange ?? (suggestedPhrase ? { startMs: suggestedPhrase.startMs, endMs: suggestedPhrase.endMs } : { startMs: 0, endMs: referenceAudio.durationMs })}
            hasOverride={Boolean(suggestedPhrase && phraseRange && (phraseRange.startMs !== suggestedPhrase.startMs || phraseRange.endMs !== suggestedPhrase.endMs))}
            description="Zoom in on the start and end of the phrase and nudge them (±1 / ±10 / ±100 ms), then tap Use this span to loop and rate just that. Nothing is saved: the clip and its trim are untouched (only Adjust clip changes those), and this span is forgotten when you leave."
            saveLabel="Use this span"
            resetLabel="Back to the estimate"
            onSave={(range) => {
              setLoopWindow(range);
              setTargetRange(range);
              setEditingPhrase(false);
            }}
            onReset={() => {
              // Back to the estimate (or the whole sentence when there is none).
              const range = suggestedPhrase ? { startMs: suggestedPhrase.startMs, endMs: suggestedPhrase.endMs } : null;
              setLoopWindow(range);
              setTargetRange(range);
              setEditingPhrase(false);
            }}
            onCancel={() => setEditingPhrase(false)}
          />
        ) : (
          <div>
            <button
              type="button"
              disabled={isLoopingReps || isRecording}
              onClick={() => {
                // The editor plays its own audio: stop any target loop first.
                targetLoopCoordinator.current.cancel();
                setIsLoopingTarget(false);
                setEditingPhrase(true);
              }}
            >
              Fine-tune phrase
            </button>
          </div>
        )
      ) : null}
      {suggestedPhrase && mode === 'phrase' &&
      phraseRange && phraseRange.startMs === suggestedPhrase.startMs && phraseRange.endMs === suggestedPhrase.endMs ? (
        // Applied: keep a visible confirmation (the chain panel hides Fine-tune/rating, so the offer vanishing looked like a bug).
        <div className="row" style={{ alignItems: 'center', flexWrap: 'wrap' }} data-testid="suggested-phrase-applied">
          <span className="muted">Shadowing phrase:</span>
          <strong lang="ja">{suggestedPhrase.text}</strong>
        </div>
      ) : null}
      {suggestedPhrase && mode === 'phrase' &&
      !(phraseRange && phraseRange.startMs === suggestedPhrase.startMs && phraseRange.endMs === suggestedPhrase.endMs) ? (
        <div className="row" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
          <span className="muted">Suggested phrase{suggestedPhrase.wordLabel ? ` (covers ${suggestedPhrase.wordLabel})` : ''}:</span>
          <strong lang="ja">{suggestedPhrase.text}</strong>
          <button
            type="button"
            onClick={() => {
              const range = { startMs: suggestedPhrase.startMs, endMs: suggestedPhrase.endMs };
              setLoopWindow(range);
              setTargetRange(range);
            }}
          >
            Use this phrase
          </button>
        </div>
      ) : null}
      {referenceAudio && mode === 'phrase' && phraseRange && isPhraseRange(phraseRange, referenceAudio.durationMs) ? (
        <PhraseShadowRating
          key={`${referenceAudio.id}:${phraseRange.startMs}:${phraseRange.endMs}`}
          bookId={bookId}
          sentenceId={sentenceId}
          sentenceAudioId={referenceAudio.id}
          clipDurationMs={referenceAudio.durationMs}
          range={phraseRange}
          visitId={visitId}
        />
      ) : null}
      {referenceAudio && !hideTranscript && !showMeaningInstead ? (
        <label className="muted" style={{ fontSize: '0.85rem' }}>
          Wrap pitch chart{' '}
          <select
            value={wrapSeconds ?? ''}
            onChange={(event) => changeWrapSeconds(event.target.value ? Number(event.target.value) : undefined)}
          >
            <option value="">Off</option>
            {CONTOUR_WRAP_OPTIONS.map((seconds) => (
              <option key={seconds} value={seconds}>every {seconds}s</option>
            ))}
          </select>
        </label>
      ) : null}
      {referenceAudio ? (
        <label className="muted" style={{ fontSize: '0.85rem' }}>
          Pitch scale{' '}
          <select value={contourScale} onChange={(event) => changeContourScale(event.target.value === 'raw' ? 'raw' : 'normalized')}>
            <option value="normalized">Speaker-normalized</option>
            <option value="raw">Raw Hz (unaltered)</option>
          </select>
        </label>
      ) : null}
      {referenceAudio ? (
        <label className="muted" style={{ fontSize: '0.85rem' }}>
          Gold bar delay{' '}
          <select value={playheadDelayMs ?? 'auto'} onChange={(event) => changePlayheadDelay(event.target.value === 'auto' ? null : Number(event.target.value))}>
            <option value="auto">Automatic</option>
            {PLAYHEAD_DELAY_OPTIONS_MS.map((ms) => (
              <option key={ms} value={ms}>{ms} ms</option>
            ))}
          </select>
          {' '}<span>Lower it if the bar trails the voice you hear.</span>
        </label>
      ) : null}
      {isLoopingReps && loopLeadInMs > 0 ? (
        <LeadInCountdown getRemainingMs={shadowing.getShadowLeadInRemainingMs} />
      ) : null}
      {isLoopingReps && !hideTranscript ? (
        <div className="jp jp-lg" aria-label="Sentence being shadowed">
          {showMeaningInstead && sentence.translation ? (
            sentence.translation
          ) : (
            <ShadowSentenceText
              sentence={sentence}
              mode={textMode}
              known={knownExpressions ?? EMPTY_KNOWN}
              highlight={highlightChars}
            />
          )}
        </div>
      ) : null}
      {isLoopingReps && !hideTranscript && !showMeaningInstead && sentence.translation ? (
        <div className="muted" data-testid="shadow-loop-translation" aria-label="Sentence translation">
          {sentence.translation}
        </div>
      ) : null}
      {referenceAudio && isLoopingReps && shadowing.shadowActive ? (
        <LiveShadowWaveform
          referenceBlob={referenceAudio.blob}
          range={loopRange ?? undefined}
          active={isLoopingReps && shadowing.shadowActive}
          getMediaTime={shadowing.getShadowMediaTime}
          isHeld={shadowing.isShadowLoopInGap}
          analyser={shadowing.getShadowAnalyser()}
          sampleRate={shadowing.getShadowSampleRate()}
          inputLabel={shadowing.getShadowInputLabel()}
          showWaveform={false}
          pitchScale={contourScale}
          outputLatencySeconds={playheadDelayMs === null ? undefined : playheadDelayMs / 1000}
          wrapSeconds={wrapSeconds}
          leadInMs={loopLeadInMs}
          tailMs={loopGapMs}
          playbackRate={speed}
          getLeadInRemainingMs={shadowing.getShadowLeadInRemainingMs}
        />
      ) : null}
      {referenceAudio && !hideTranscript && !showMeaningInstead ? (
        <ShadowSentenceHighLow
          referenceAudioId={referenceAudio.id}
          referenceBlob={referenceAudio.blob}
          transcript={sentence.japanese}
          highlight={highlightRange}
        />
      ) : null}
      {isLoopingReps && shadowing.error ? <p className="muted">{shadowing.error}</p> : null}
    </div>
  );

  return (
    <div className="stack">
      {shadowingNote ? (
        <section className="panel" style={{ padding: '0.5rem 0.75rem' }}>
          <p style={{ margin: 0, fontSize: '0.9rem', whiteSpace: 'pre-wrap' }}>{shadowingNote}</p>
        </section>
      ) : null}
      {sentenceId ? (
        <ShadowSnoozeButtons sentenceId={sentenceId} onSnoozed={onSnoozed ?? (() => navigate(-1))} />
      ) : null}
      {quietMode ? (
        <section className="panel stack" style={{ gap: '0.4rem' }}>
          <strong>Quiet mode is on</strong>
          <p className="muted" style={{ margin: 0, fontSize: '0.9rem' }}>
            Shadowing needs you to speak aloud. New sessions skip it while quiet mode is on —
            this page still works if you&rsquo;ve found somewhere you can talk.
          </p>
          <button
            type="button"
            className="ghost"
            style={{ alignSelf: 'flex-start' }}
            onClick={() => void updateSettings({ quietMode: false })}
          >
            Turn off quiet mode
          </button>
        </section>
      ) : null}

      <section className={embedded ? 'stack shadow-compact' : 'panel stack shadow-compact'} aria-label={embedded ? 'Shadowing' : undefined}>
        {embedded ? null : (
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <div>
            <div className="muted">{book?.title} · Shadow</div>
          </div>
          <div className="row">
            <label>
              Layout
              <select value={chapterMode ? 'chapter' : 'original'} onChange={(event) => changeLayout(event.target.value === 'chapter')}>
                <option value="chapter">Chapter + icons</option>
                <option value="original">Original · sentence</option>
              </select>
            </label>
          </div>
        </div>
        )}
        {referenceAudio && !hideTranscript ? <NativePitchPractice
          audio={referenceAudio}
          japanese={sentence.japanese}
          disabled={isRecording || loopBusy}
          onStart={() => {
            referenceAudioRef.current?.pause();
            targetLoopCoordinator.current.cancel();
            setIsLoopingTarget(false);
            stopComparison();
          }}
        /> : null}
        {practiceBar}
        {embedded ? (
          <>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" onClick={() => setShowMeaningInstead((value) => !value)} disabled={!sentence.translation}>
                {showMeaningInstead ? 'Show Japanese' : 'Show meaning instead'}
              </button>
              <button type="button" onClick={() => setHideTranscript((value) => !value)}>
                {hideTranscript ? 'Show transcript' : 'Hide transcript'}
              </button>
            </div>
            <div className="row" style={{ alignItems: 'center' }}>
              {transcriptNode}
            </div>
          </>
        ) : chapterMode ? (
          <>
            <div className="gloss-workbench">
              {hideTranscript ? (
                <div className="muted">Audio-only practice</div>
              ) : (
                <ChapterReader
                  sentenceId={sentenceId}
                  bookId={bookId}
                  showEnglish={false}
                  onOpen={(id) => navigate(`/books/${bookId}/shadow/${id}`)}
                  activeView={transcriptNode}
                  fallbackContext={[]}
                />
              )}
              <div className="gloss-rail" role="toolbar" aria-label="Shadowing tools" aria-orientation="vertical">
                <button type="button" className="icon-button" aria-pressed={showMeaningInstead}
                  aria-label={showMeaningInstead ? 'Show Japanese' : 'Show meaning instead'}
                  title={showMeaningInstead ? 'Show Japanese' : 'Show meaning instead'}
                  disabled={!sentence.translation} onClick={() => setShowMeaningInstead((value) => !value)}>意</button>
                <button type="button" className="icon-button" aria-pressed={hideTranscript}
                  aria-label={hideTranscript ? 'Show transcript' : 'Hide transcript'}
                  title={hideTranscript ? 'Show transcript' : 'Hide transcript'}
                  onClick={() => setHideTranscript((value) => !value)}>{hideTranscript ? '👁' : '🙈'}</button>
                {referenceAudio && referenceUrl ? (
                  <>
                    <button type="button" className="icon-button" aria-label="Mark start" title="Mark start of the target range" onClick={handleMarkStart}>⟦</button>
                    <button type="button" className="icon-button" aria-label="Mark end" title="Mark end of the target range" onClick={handleMarkEnd}>⟧</button>
                    {targetRange ? (
                      <>
                        <button type="button" className="icon-button" aria-pressed={isLoopingTarget}
                          aria-label={isLoopingTarget ? 'Stop loop' : 'Loop target'} title={isLoopingTarget ? 'Stop loop' : 'Loop target'}
                          disabled={!isLoopingTarget && targetRange.endMs <= targetRange.startMs}
                          onClick={() => void handleToggleTargetLoop()}>{isLoopingTarget ? '⏹' : '🔁'}</button>
                        <button type="button" className="icon-button" aria-label="Clear target" title="Clear target" onClick={handleClearTarget}>✕</button>
                      </>
                    ) : null}
                  </>
                ) : null}
                <Link className="icon-button" to={`/books/${bookId}/practice/${sentenceId}`} aria-label="Back to Practice" title="Back to Practice">←</Link>
                <button type="button" className="icon-button danger" aria-label="Delete (ad / junk)" title="Delete (ad / junk)"
                  disabled={confirmDeleteSentence} onClick={() => setConfirmDeleteSentence(true)}>🗑</button>
              </div>
            </div>
            {confirmDeleteSentence ? (
              <div className="row">
                <span className="muted">Delete this sentence?</span>
                <button type="button" className="danger"
                  onClick={async () => { await deleteSentenceCascade(sentenceId); navigate(`/books/${bookId}`); }}>
                  Confirm delete
                </button>
                <button type="button" onClick={() => setConfirmDeleteSentence(false)}>Cancel</button>
              </div>
            ) : null}
          </>
        ) : (
          <>
        <div className="row" style={{ justifyContent: 'flex-end' }}>
            <button
              type="button"
              onClick={() => setShowMeaningInstead((value) => !value)}
              disabled={!sentence.translation}
            >
              {showMeaningInstead ? 'Show Japanese' : 'Show meaning instead'}
            </button>
            <button type="button" onClick={() => setHideTranscript((value) => !value)}>
              {hideTranscript ? 'Show transcript' : 'Hide transcript'}
            </button>
            <Link to={`/books/${bookId}/practice/${sentenceId}`}>
              <button type="button">Back to Practice</button>
            </Link>
            {confirmDeleteSentence ? (
              <>
                <button
                  type="button"
                  className="danger"
                  onClick={async () => {
                    await deleteSentenceCascade(sentenceId);
                    navigate(`/books/${bookId}`);
                  }}
                >
                  Confirm delete
                </button>
                <button type="button" onClick={() => setConfirmDeleteSentence(false)}>
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                className="danger"
                onClick={() => setConfirmDeleteSentence(true)}
              >
                Delete (ad / junk)
              </button>
            )}
          </div>
        <div className="row" style={{ alignItems: 'center' }}>
          {transcriptNode}
        </div>
          </>
        )}

        {!referenceAudio || !referenceUrl ? (
          <p className="muted">
            No reference audio for this sentence yet — import one from
            Practice. You can still record and save shadowing attempts below.
          </p>
        ) : (
          <div className="stack">
            {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
            <audio
              ref={referenceAudioRef}
              controls
              src={referenceUrl}
              aria-label="Reference audio"
              className="audio-player"
              onError={handleReferenceAudioError}
            />
            {referenceError ? <p className="muted">{referenceError}</p> : null}
            {data?.referenceAudio && (data.referenceAudio.sourceUrl ?? book?.sourceUrl) ? (
              <SentenceAudioAdjuster
                audio={data.referenceAudio}
                sourceUrl={(data.referenceAudio.sourceUrl ?? book?.sourceUrl)!}
              />
            ) : null}
            <SpeedControl speed={speed} onChange={setSpeed} />
            <div className="row" style={{ alignItems: 'center' }} ref={targetControlsRef}>
              {chapterMode && !embedded ? null : (
                <>
                  <button type="button" onClick={handleMarkStart}>
                    Mark start
                  </button>
                  <button type="button" onClick={handleMarkEnd}>
                    Mark end
                  </button>
                </>
              )}
              {targetRange ? (
                <>
                  <span className="muted">
                    Target: {formatDuration(targetRange.startMs)}–
                    {formatDuration(targetRange.endMs)}
                  </span>
                  {chapterMode && !embedded ? null : (
                    <>
                      <button
                        type="button"
                        disabled={!isLoopingTarget && targetRange.endMs <= targetRange.startMs}
                        onClick={() => void handleToggleTargetLoop()}
                      >
                        {isLoopingTarget ? 'Stop loop' : 'Loop target'}
                      </button>
                      <button type="button" onClick={handleClearTarget}>
                        Clear target
                      </button>
                    </>
                  )}
                </>
              ) : null}
            </div>
            {isLoopingReps ? (
              <p className="muted" style={{ margin: 0, fontSize: '0.85rem' }}>
                Speed and the target range stay live — adjust them without stopping the loop.
              </p>
            ) : null}
          </div>
        )}
      </section>

      <section className="panel stack">
        <strong>Record &amp; analyze</strong>
        <div className="row" style={{ alignItems: 'center' }}>
          <button
            type="button"
            disabled={calibrating || isRecording || loopBusy}
            onClick={() => void handleCalibrate()}
          >
            {calibrating ? 'Calibrating…' : 'Calibrate mic'}
          </button>
        </div>
        {calibration ? (
          <ul className="stack" style={{ margin: 0 }}>
            {calibration.guidance.map((line) => (
              <li key={line} className="muted">
                {line}
              </li>
            ))}
          </ul>
        ) : null}
        {calibrationError ? <p className="muted">{calibrationError}</p> : null}

        {shadowing.error && !isLoopingReps ? (
          <p className="muted">{shadowing.error}</p>
        ) : null}

        {pendingAttempt && pendingUrl ? (
          <div className="stack">
            <div className="row" style={{ alignItems: 'center' }}>
              {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
              <audio controls src={pendingUrl} />
            </div>
            <label>
              Notes <span className="muted">(optional)</span>
              <input
                value={draftNotes}
                onChange={(event) => setDraftNotes(event.target.value)}
                placeholder="Focus for next time…"
              />
            </label>
            <div className="row" style={{ alignItems: 'center' }}>
              <button type="button" onClick={() => void handleSave()}>
                Save attempt
              </button>
              <button
                type="button"
                onClick={() => {
                  setPendingAttempt(null);
                  setDraftNotes('');
                }}
              >
                Discard
              </button>
            </div>
          </div>
        ) : null}
        {saveError ? <p className="muted">{saveError}</p> : null}

        <div className="stack">
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
            <strong>Past attempts</strong>
            <Link to="/pronunciation" className="muted" style={{ fontSize: '0.85rem' }}>
              Pronunciation profile →
            </Link>
          </div>
          {shadowEncounterNote ? (
            <p className="muted" style={{ margin: 0, fontSize: '0.85rem' }}>
              Counted as a natural encounter with this sentence — its reading review is
              scheduled a little further out.
            </p>
          ) : null}
          {attempts.length === 0 ? (
            <p className="muted">No shadowing attempts recorded yet.</p>
          ) : (
            <>
            {pendingSnapshots.length > 0 && referenceAudio ? (
              <div className="row" style={{ alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  disabled={snapshotBackfill?.running === true}
                  onClick={() => void handleBackfillSnapshots(pendingSnapshots)}
                >
                  {snapshotBackfill?.running
                    ? `Comparing… ${snapshotBackfill.done}/${snapshotBackfill.total}`
                    : `Add or refresh pitch comparison for ${pendingSnapshots.length} earlier attempt${pendingSnapshots.length === 1 ? '' : 's'}`}
                </button>
                <span className="muted" style={{ fontSize: '0.8rem' }}>
                  Needed for the grid, overlay and pitch line. May take a minute.
                </span>
              </div>
            ) : null}
            {snapshotBackfill && !snapshotBackfill.running ? (
              <p className="muted" style={{ margin: 0, fontSize: '0.85rem' }}>{snapshotBackfill.message}</p>
            ) : null}
            <AttemptPitchGrid
              // Deleting an attempt leaves its analysis summary behind; only attempts still in the list count here.
              summaries={analysisSummaries.filter((summary) => attempts.some((attempt) => attempt.id === summary.id))}
              labelFor={(_id, createdAt) =>
                new Date(createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
              }
              playing={comparingAttempts}
              onCompare={(a, b) => void handleCompareAttempts(a, b)}
              onStop={() => shadowing.stopComparison()}
            />
            <ul className="stack" style={{ listStyle: 'none', padding: 0 }}>
              {attempts.map((attempt) => (
                <li key={attempt.id} className="stack">
                  <div
                    className="row"
                    style={{ justifyContent: 'space-between', alignItems: 'center' }}
                  >
                    <div>
                      <div>
                        {new Date(attempt.createdAt).toLocaleString()}
                        {attempt.isFavorite ? ' ★' : ''}
                      </div>
                      <div className="muted">
                        {formatDuration(attempt.durationMs)}
                        {attempt.manualRating ? ` · ${attempt.manualRating}` : ''}
                      </div>
                      {attempt.notes ? <p className="muted">{attempt.notes}</p> : null}
                      {historyByAttemptId.has(attempt.id) ? (
                        <div className="muted">
                          Timing: {historyByAttemptId.get(attempt.id)!.timingLabel}
                          {` · Pitch: ${historyByAttemptId.get(attempt.id)!.pitchLabel}`}
                        </div>
                      ) : null}
                    </div>
                    <div className="row">
                      <button
                        type="button"
                        aria-pressed={Boolean(attempt.isFavorite)}
                        onClick={() =>
                          void setAttemptFavorite(attempt.id, !attempt.isFavorite)
                        }
                      >
                        {attempt.isFavorite ? 'Unfavorite' : 'Favorite'}
                      </button>
                      <button
                        type="button"
                        disabled={!referenceAudio}
                        onClick={() => void handleAlternate(attempt)}
                      >
                        {shadowing.comparison?.mode === 'alternate' &&
                        shadowing.comparison.attemptId === attempt.id
                          ? 'Playing…'
                          : 'Alternate'}
                      </button>
                      <button
                        type="button"
                        disabled={!referenceAudio}
                        onClick={() => void handleDualEar(attempt)}
                      >
                        {shadowing.comparison?.mode === 'dualEar' &&
                        shadowing.comparison.attemptId === attempt.id
                          ? 'Playing…'
                          : 'Dual-ear'}
                      </button>
                      <button
                        type="button"
                        disabled={!referenceAudio}
                        className={analyzingAttemptId === attempt.id ? 'primary' : undefined}
                        aria-pressed={analyzingAttemptId === attempt.id}
                        onClick={() =>
                          setAnalyzingAttemptId((current) =>
                            current === attempt.id ? null : attempt.id,
                          )
                        }
                      >
                        {analyzingAttemptId === attempt.id ? 'Close analysis' : 'Analyze'}
                      </button>
                      {RATINGS.map((rating) => (
                        <button
                          key={rating.value}
                          type="button"
                          className={
                            attempt.manualRating === rating.value ? 'primary' : undefined
                          }
                          aria-pressed={attempt.manualRating === rating.value}
                          onClick={() => void handleRate(attempt.id, rating.value)}
                        >
                          {rating.label}
                        </button>
                      ))}
                      <button type="button" onClick={() => void handleDelete(attempt.id)}>
                        Delete
                      </button>
                    </div>
                  </div>
                  {analyzingAttemptId === attempt.id && referenceAudio ? (
                    <AnalysisPanel
                      sentenceId={sentenceId}
                      referenceAudioId={referenceAudio.id}
                      referenceBlob={referenceAudio.blob}
                      attemptId={attempt.id}
                      attemptCreatedAt={attempt.createdAt}
                      learnerBlob={attempt.blob}
                      transcript={sentence.japanese}
                      moraUnits={moraUnits}
                      hasReading={Boolean(sentence.readingOnly || sentence.inlineReading)}
                      durationHintSeconds={attempt.durationMs / 1000}
                      targetRange={targetRange ?? undefined}
                      referencePlaybackRate={attempt.referencePlaybackRate}
                      onProposeSegment={handlePracticeSegment}
                    />
                  ) : null}
                </li>
              ))}
            </ul>
            </>
          )}
        </div>

        {/* Hidden player used only for Alternate playback's attempt side,
            which needs a real HTMLAudioElement reference (see
            PlaybackCoordinator.alternate). The reference side reuses the
            visible player above. */}
        {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
        <audio ref={attemptAudioRef} aria-label="Attempt audio" hidden />
        {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
        <audio ref={compareAudioARef} aria-label="Earlier attempt audio" hidden />
        {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
        <audio ref={compareAudioBRef} aria-label="Later attempt audio" hidden />
        {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
        <audio
          ref={ephemeralAudioRef}
          src={ephemeralUrl ?? undefined}
          aria-label="Close-shadow rep"
          hidden
        />
      </section>
    </div>
  );
}
