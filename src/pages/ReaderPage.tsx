import { resolveBookTranslation } from '../lib/bookScoped';
import { pickSentenceAudio } from '../lib/bookScoped';
import { useLiveQuery } from 'dexie-react-hooks';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';

import { ChunkPuzzleStrip } from '../components/ChunkPuzzleStrip';
import { EpisodePreparationPanel } from '../components/EpisodePreparationPanel';
import { KaraokeSentenceText } from '../components/KaraokeSentenceText';
import {
  DictationBlankLine,
  DictationBlankPanel,
  ReadingCheckLine,
  ReadingCheckPanel,
  PatternFeedbackPanel,
  ReadCheckPanel,
  ShadowSelfRating,
  WordFeedbackPanel,
  GrammarCheckPanel,
  WordMeaningPanel,
  type ReaderPattern,
  type ReaderToolOutcome,
  type ReaderWord,
} from '../components/ReaderTools';
import { EarTilesBank, EarTilesSlots, particleGlossDecisions } from '../components/EarTilesCheck';
import {
  EMPTY_EAR_TILES_PROGRESS,
  buildCheckPuzzle,
  buildTileDictation,
  dictationTileContaining,
  earTilesDone,
  nextDictationTile,
  tapEarTile,
  tileToolUnavailableReason,
  type EarTilesProgress,
  type EarTilesPuzzle,
  type TileDictation,
} from '../lib/earTiles';
import { readExtrasForSentences, withChapterExtras } from '../db/sentenceExtras';
import { createId } from '../lib/ids';
import { fillSentenceGlosses } from '../lib/sentenceGlossFill';
import { shadowTargetKey } from '../lib/pronunciationOutcome';
import { earTilesOutcome, earTilesTargetKey } from '../lib/listeningEvidence';
import { chooseFollowUp, chooseFollowUpForCause, FOLLOW_UP_ASPECT, type FollowUpCause, type FollowUpChoice, type FollowUpTool } from '../lib/followUpOffer';
import { stepTimer } from '../lib/pageTiming';
import { readingCheckTargetKey } from '../lib/readingMissSteps';
import { meaningCheckTargetKey, readingFeedbackTargetKey } from '../lib/wordEvidence';
import { grammarFeedbackTargetKey } from '../lib/grammarEvidence';
import { SentenceWalkthrough, walkthroughChunks } from '../components/SentenceWalkthrough';
import { glossesFromWords } from '../lib/chunkGlosses';
import { mergeChapterConstructionDrafts, mergeChapterWalkthroughs } from '../lib/contextWalkthrough';
import { WordGlossList, type CompareAids } from '../components/TargetLessonCard';
import { holdSyncForForegroundRead, whenSyncIdle } from '../sync/progress';
import { getPiecePracticeCandidates } from '../db/repo/piecePractice';
import { ensureDefaultBookChapter, getDb, getEpisodeFocus, getSavedWordStatus, getReaderEvidenceLevels, getStrengthKnownExpressions, readRowsByKeys, readSentenceAudioKeys, readSentenceAudioByIds, listSentenceLearningEvents, logGlossDecision, logSentenceLearningEvent, resetSentenceWalkthrough, ensureVocabularyItem, getWordMeaningCheckTarget, getReadingCheckTarget, READER_STRENGTH_CACHE_MS, readSettings, updateSettings, withoutUnseenAiLinks, loadOtherWordContexts, deleteSentenceCascade } from '../db/repository';
import type { WordContext } from '../lib/wordContexts';
import { registerReportContext } from '../lib/reportContext';
import type { BookSentence, Sentence, SentenceAudio, StructureDraftChunk } from '../domain/types';
import { useNativeAudio } from '../hooks/useNativeAudio';
import { FuriganaText } from '../lib/furigana';
import { newWordSegments } from '../lib/newWordFurigana';
import { storedTextMode, storeTextMode, TEXT_MODE_GLYPHS, TEXT_MODE_LABELS, TEXT_MODE_ORDER, type ReaderTextMode } from '../lib/readerTextMode';
import type { EpisodeFocusTarget } from '../lib/episodeFocus';
import type { EvidenceLevel } from '../lib/wordStrength';
import { isPreparationStale } from '../lib/episodePreparation';
import { SentenceJourneyDetails } from '../components/SentenceJourneyDetails';
import { buildSentenceJourney, sentencesReadyToRevisit } from '../lib/sentenceJourney';
import { describeSentenceProgress, glossableWords, sentenceWordHelp, summariseSentenceProgress } from '../lib/sentenceLearning';
import { isGlossOnlySuggestion } from '../lib/vocabularySuggestions';
import { PLAYBACK_SPEEDS } from '../lib/recording';
import { watchSlowOperation } from '../lib/slowOperation';
import { SentenceAudioAdjuster } from '../components/SentenceAudioAdjuster';
import { ReloadSentenceAudioButton } from '../components/ReloadSentenceAudioButton';

// The shadowing workspace (recording, pitch analysis) is heavy; load it only when the tool is opened.
const ShadowWorkspace = lazy(() => import('./ShadowPage').then((module) => ({ default: module.ShadowWorkspace })));

/**
 * Always-available, non-graded chapter/book read-along (2026-09-23 roadmap
 * idea, un-gated per user request 2026-09-26 — no vocabulary-coverage
 * unlock, just an occasional comprehension self-check). Not a card: no
 * `Review` row, no FSRS, no self-rating, same treatment as `ShadowPage`/`/play`.
 */
const READER_LAYOUT_KEY = 'satori-glossbook:reader-layout';
/** Longest the Reader's strength shading waits for a running sync before scanning anyway. */
const STRENGTH_SYNC_WAIT_MS = 20_000;
const NO_AUDIO_ROWS: SentenceAudio[] = [];
/** Clips read per IndexedDB request: small enough that one slow read never holds the whole episode. */
const AUDIO_BATCH = 6;

export function ReaderPage() {
  // `word` is set on a Word check moved to a sentence the learner hasn't studied (/check/:sentenceId/:word).
  const { bookId = '', sentenceId: lessonSentenceId, word: checkWord } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  // /books/:bookId/check/:sentenceId (planner Word check step) and /recall/:sentenceId (Read check step) open that
  // sentence's tool, not its walkthrough.
  const { pathname, search } = useLocation();
  const isWordCheckRoute = pathname.includes('/check/');
  const isGrammarCheckRoute = pathname.includes('/grammar-check/');
  const isReadCheckRoute = pathname.includes('/recall/');
  // /write/:sentenceId (planner Write check step) opens the walkthrough straight on the Write card.
  const isWriteRoute = pathname.includes('/write/');
  const isShadowRoute = pathname.includes('/speak/');
  // /tiles/:sentenceId and /dictate/:sentenceId (planner Ear tiles / Dictation steps) open that tool on the sentence.
  const isTilesRoute = pathname.includes('/tiles/');
  const isDictateRoute = pathname.includes('/dictate/');
  // /reading/:sentenceId (planner Reading check on a word missed in the reader) opens the typed-reading check.
  const isReadingRoute = pathname.includes('/reading/');
  // /books/:bookId/learn/:sentenceId (planner lesson step) shows the sentence's own chapter.
  const lessonChapterId = useLiveQuery(
    async () =>
      lessonSentenceId
        ? (await getDb().bookSentences.where('[bookId+sentenceId]').equals([bookId, lessonSentenceId]).first())
            ?.chapterId ?? null
        : null,
    [bookId, lessonSentenceId],
  );
  const chapterId = searchParams.get('chapter') || lessonChapterId || undefined;
  // A planner step stores the book it was planned against; if the sentence has since moved to another book
  // (e.g. an episode move or repair), follow it there instead of opening a book that doesn't hold it.
  const movedToBookId = useLiveQuery(
    async () => {
      if (!lessonSentenceId) return null;
      const db = getDb();
      const here = await db.bookSentences.where('[bookId+sentenceId]').equals([bookId, lessonSentenceId]).first();
      if (here) return null;
      const elsewhere = await db.bookSentences.where('sentenceId').equals(lessonSentenceId).first();
      return elsewhere && elsewhere.bookId !== bookId ? elsewhere.bookId : null;
    },
    [bookId, lessonSentenceId],
  );
  useEffect(() => {
    if (!movedToBookId) return;
    navigate(`${pathname.replace(`/books/${bookId}/`, `/books/${movedToBookId}/`)}${search}`, { replace: true });
  }, [movedToBookId, bookId, pathname, search, navigate]);
  const native = useNativeAudio();
  const settings = useLiveQuery(() => readSettings(), []);
  const [displayMode, setDisplayModeState] = useState<ReaderTextMode>(() => storedTextMode() ?? 'new');
  function setDisplayMode(mode: ReaderTextMode) {
    setDisplayModeState(mode);
    storeTextMode(mode);
  }
  const [playbackRate, setPlaybackRate] = useState(1);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [loopSentence, setLoopSentence] = useState(false);
  const [loopAll, setLoopAll] = useState(false);
  const loopAllRef = useRef(false);
  loopAllRef.current = loopAll;
  const singleIndexRef = useRef<number | null>(null);
  const spanRef = useRef<{ start: number; end: number } | null>(null);
  const [contextBefore, setContextBefore] = useState(0);
  const [contextAfter, setContextAfter] = useState(0);
  const [barMenuOpen, setBarMenuOpen] = useState(false);
  const [revealedTranslations, setRevealedTranslations] = useState<Set<string>>(
    () => new Set(),
  );
  /** Sentences with the ungated heuristic structure preview open — a rough, client-side-only chunk guess (no AI, no saved analysis), available regardless of whether the sentence has cleared the `continue_book` gate yet. */
  const [revealedStructures, setRevealedStructures] = useState<Set<string>>(
    () => new Set(),
  );
  const [walkthroughId, setWalkthroughId] = useState<string>();
  // Inline two-step delete (window.confirm is a silent no-op in the installed iOS PWA).
  const [deleteState, setDeleteState] = useState<{ sentenceId: string; phase: 'confirm' | 'deleting' } | undefined>();
  /** Sentence whose Write check is open; its Japanese and word help stay hidden meanwhile. */
  const [writeCheckId, setWriteCheckId] = useState<string>();
  const walkthroughProductionPrep = useLiveQuery(
    async () => (walkthroughId ? (await getDb().sentenceExtras.get(walkthroughId))?.productionPrep : undefined),
    [walkthroughId],
  );
  const piecePracticeCandidates = useLiveQuery(
    async () => (writeCheckId ? getPiecePracticeCandidates(writeCheckId, bookId) : undefined),
    [writeCheckId, bookId],
  );
  /** Why a tool that was just tapped could not open on a sentence (shown under it, so a tap never does nothing silently). */
  const [toolNotice, setToolNotice] = useState<{ sentenceId: string; text: string; missingAudio?: boolean } | undefined>();
  /** Visits whose check was answered (Got it / Needed help). */
  const [answeredVisits, setAnsweredVisits] = useState<ReadonlySet<string>>(new Set());
  /** The in-place study tool open on a sentence: a dictation blank (with its tile), a word-meaning check or an Ear Tiles round. */
  const [readerTool, setReaderTool] = useState<
    { sentenceId: string; kind: 'dictate'; tile: number; visitId: string } |
    { sentenceId: string; kind: 'meaning'; visitId: string; expression?: string } |
    { sentenceId: string; kind: 'reading'; visitId: string; wordId: string; surface: string; tile: TileDictation; word?: { expression: string; reading: string; meaning: string } } |
    { sentenceId: string; kind: 'grammar'; visitId: string } |
    { sentenceId: string; kind: 'recall'; visitId: string; revealed: boolean; offer?: FollowUpChoice } |
    { sentenceId: string; kind: 'shadow'; visitId: string; focusSurface?: string; fromSessionStep?: boolean } |
    { sentenceId: string; kind: 'tiles'; visitId: string; puzzle: EarTilesPuzzle; progress: EarTilesProgress } |
    undefined
  >();
  /** The word the learner tapped for "did you know it" feedback; independent of the study tools so it works during a walkthrough or shadowing. */
  /** Evidence level per tappable word/pattern of the focused sentence (`word:<id>` / `pattern:<id>`); display only. */
  const [evidence, setEvidence] = useState<{ sentenceId: string; levels: Map<string, EvidenceLevel> } | undefined>();
  const [tappedWord, setTappedWord] = useState<{ sentenceId: string; expression: string; visitId: string } | undefined>();
  /** The grammar pattern the learner tapped for feedback; like `tappedWord`, independent of the study tools. */
  const [tappedPattern, setTappedPattern] = useState<{ sentenceId: string; patternId: string; visitId: string } | undefined>();
  /** Per-sentence override of the default word help: show every word, or none. */
  const [wordHelpOverride, setWordHelpOverride] = useState<Map<string, 'all' | 'none'>>(() => new Map());
  /** Other studied sentences carrying a sentence's listed words, loaded when the learner asks ('loading' while reading). */
  const [otherContexts, setOtherContexts] = useState<Map<string, 'loading' | Map<string, WordContext[]>>>(() => new Map());
  function showOtherContexts(sentenceId: string, expressions: readonly string[]) {
    setOtherContexts((prev) => new Map(prev).set(sentenceId, 'loading'));
    void loadOtherWordContexts(sentenceId, expressions)
      .then((found) => setOtherContexts((prev) => new Map(prev).set(sentenceId, found)))
      .catch(() => setOtherContexts((prev) => { const next = new Map(prev); next.delete(sentenceId); return next; }));
  }
  const rowRefs = useRef<Array<HTMLDivElement | null>>([]);
  const [chapterMode, setChapterMode] = useState(() => {
    try { return localStorage.getItem(READER_LAYOUT_KEY) !== 'original'; } catch { return true; }
  });
  const [selectedId, setSelectedId] = useState<string>();
  function changeLayout(chapter: boolean) {
    setChapterMode(chapter);
    try { localStorage.setItem(READER_LAYOUT_KEY, chapter ? 'chapter' : 'original'); } catch { /* storage unavailable */ }
  }

  useEffect(() => {
    if (settings && !storedTextMode()) {
      setDisplayModeState(settings.textDisplayMode === 'plain' ? 'new' : settings.textDisplayMode);
    }
  }, [settings]);

  const loadedData = useLiveQuery(async () => {
    // A lesson route learns its chapter from the query above. Until then `chapterId` is unset, which
    // would load the whole book (1,900+ sentences) only for it to be discarded and redone for the chapter.
    if (lessonSentenceId && !searchParams.get('chapter') && lessonChapterId === undefined) return undefined;
    const timer = stepTimer('reader.data');
    try {
      const db = getDb();
      const rawBook = await db.books.get(bookId);
      timer.mark('book');
      if (!rawBook) return null;
      const allMemberships = await db.bookSentences
        .where('bookId')
        .equals(bookId)
        .sortBy('position');
      timer.mark('memberships');
      const memberships = chapterId
        ? allMemberships.filter((item) => item.chapterId === chapterId)
        : allMemberships;
      const sentences = await db.sentences.bulkGet(
        memberships.map((item) => item.sentenceId),
      );
      timer.mark('sentences');
      const rows: { membership: BookSentence; sentence: Sentence }[] = [];
      memberships.forEach((membership, index) => {
        const sentence = sentences[index];
        if (sentence) {
          rows.push({
            membership,
            sentence: membership.translation
              ? { ...sentence, translation: resolveBookTranslation(sentence, membership) }
              : sentence,
          });
        }
      });
      const sentenceIds = rows.map((row) => row.sentence.id);
      const contentExpressions = [
        ...new Set(
          rows.flatMap((row) =>
            row.sentence.vocabularySuggestions
              .filter((suggestion) => suggestion.selectedByDefault)
              .map((suggestion) => suggestion.expression),
          ),
        ),
      ];
      timer.count('sentences', rows.length);
      timer.count('expressions', contentExpressions.length);
      // These reads don't depend on one another. Run back to back, each waits its turn behind sync writes in
      // IndexedDB (a slow iPhone load spent 15s in one of them); issued together they share that wait.
      const [book, analyses, { savedMeanings, knownExpressions }, { links, existingItems, linkedItems }, grammarRows] = await Promise.all([
        // A chapter view needs only its own sentences' extras, not every row in the book.
        timer.track('extras', (async () =>
          withChapterExtras(rawBook, chapterId ? await readExtrasForSentences(sentenceIds) : undefined))()),
        timer.track('analyses', db.analyses.bulkGet(sentenceIds)),
        timer.track('savedWordStatus', getSavedWordStatus(contentExpressions, { skipStrength: true })),
        // The words a learner can tap in each sentence: its content words, in sentence order. A word that has no
        // vocabulary item yet (an unconfirmed AI draft) gets one on the first answer, so '' marks "not created yet".
        timer.track('vocabulary', (async () => {
          const links = await readRowsByKeys(db.sentenceVocabulary, 'sentenceId', sentenceIds);
          const [existingItems, linkedItems] = await Promise.all([
            readRowsByKeys(db.vocabularyItems, 'expression', contentExpressions),
            db.vocabularyItems.bulkGet([...new Set(links.map((link) => link.vocabularyItemId))]),
          ]);
          timer.count('vocabularyLinks', links.length);
          return { links, existingItems, linkedItems };
        })()),
        // Grammar patterns linked to each sentence, positioned in its text, so they can be tapped like words.
        timer.track('grammar', (async () => {
          const grammarLinks = await withoutUnseenAiLinks(await readRowsByKeys(db.sentenceGrammar, 'sentenceId', sentenceIds));
          const patternRows = await db.grammarPatterns.bulkGet([...new Set(grammarLinks.map((link) => link.grammarPatternId))]);
          timer.count('grammarLinks', grammarLinks.length);
          return { grammarLinks, patternRows };
        })()),
      ]);
      const { grammarLinks, patternRows } = grammarRows;
      const chapter = chapterId
        ? book.chapters.find((item) => item.id === chapterId) ?? null
        : null;
      const chunksBySentence = new Map(
        analyses.flatMap((analysis) => (analysis ? [[analysis.sentenceId, analysis.chunks] as const] : [])),
      );
      const particleChecksBySentence = new Map(
        analyses.flatMap((analysis) => (analysis?.particleChecks ? [[analysis.sentenceId, analysis.particleChecks] as const] : [])),
      );
      const itemById = new Map(linkedItems.flatMap((item) => (item ? [[item.id, item] as const] : [])));
      const wordsBySentence = new Map<string, ReaderWord[]>();
      for (const row of rows) {
        const seen = new Set<string>();
        const words: ReaderWord[] = [];
        const sentenceLinks = links.filter((link) => link.sentenceId === row.sentence.id);
        for (const suggestion of [...row.sentence.vocabularySuggestions].sort((a, b) => a.start - b.start)) {
          // Gloss-only words (numerals and counters like 30回, pronouns) are tappable too: the learner can still say whether they knew them.
          if ((!suggestion.selectedByDefault && !isGlossOnlySuggestion(suggestion)) || !suggestion.expression || seen.has(suggestion.expression)) continue;
          seen.add(suggestion.expression);
          const linked = sentenceLinks.find((link) => link.surfaceForm === suggestion.surface && itemById.get(link.vocabularyItemId)?.expression === suggestion.expression);
          const item = (linked ? itemById.get(linked.vocabularyItemId) : undefined)
            ?? existingItems.find((candidate) => candidate.expression === suggestion.expression && candidate.reading === suggestion.reading);
          words.push({
            vocabularyItemId: item?.id ?? '',
            surface: suggestion.surface,
            expression: suggestion.expression,
            reading: item?.reading ?? suggestion.reading,
            meaning: item?.meaning.trim() || suggestion.english?.trim() || '',
          });
        }
        wordsBySentence.set(row.sentence.id, words);
      }
      const patternById = new Map(patternRows.flatMap((pattern) => (pattern ? [[pattern.id, pattern] as const] : [])));
      const patternsBySentence = new Map<string, ReaderPattern[]>();
      for (const row of rows) {
        const japanese = row.sentence.japanese;
        const found: ReaderPattern[] = [];
        for (const link of grammarLinks) {
          if (link.sentenceId !== row.sentence.id) continue;
          const pattern = patternById.get(link.grammarPatternId);
          if (!pattern || found.some((item) => item.patternId === pattern.id)) continue;
          const surface = link.surfaceForm?.trim() ?? '';
          const exact = link.start !== undefined && link.end !== undefined && link.end > link.start && japanese.slice(link.start, link.end) === surface;
          const start = exact ? link.start! : surface ? japanese.indexOf(surface) : -1;
          if (start < 0 || !surface) continue;
          found.push({
            patternId: pattern.id, name: pattern.canonicalName, shortMeaning: pattern.shortMeaning,
            occurrenceExplanation: link.occurrenceExplanation, structuralTemplate: pattern.structuralTemplate,
            explanation: pattern.explanation, structuralNotes: pattern.structuralNotes, surface, start, end: start + surface.length,
          });
        }
        patternsBySentence.set(row.sentence.id, found.sort((a, b) => a.start - b.start));
      }
      // Drafts are keyed by sentence id, so reading the whole book (no ?chapter=) still finds them.
      const structureDrafts = Object.assign({}, ...book.chapters.map((item) => item.structureDrafts ?? {})) as Record<string, StructureDraftChunk[]>;
      const contextWalkthroughs = mergeChapterWalkthroughs(book.chapters);
      const constructionDrafts = mergeChapterConstructionDrafts(book.chapters);
      return { book, chapter, rows, chunksBySentence, particleChecksBySentence, structureDrafts, contextWalkthroughs, constructionDrafts, savedMeanings, knownExpressions, wordsBySentence, patternsBySentence };
    } finally {
      timer.done();
    }
  }, [bookId, chapterId, lessonSentenceId, lessonChapterId]);

  // Strength-based "known" words arrive after the text: the five-table scan behind them is the slowest
  // read here, and the page reads fine (just without that shading) before it lands.
  const strengthExpressionsKey = [
    ...new Set(
      (loadedData?.rows ?? []).flatMap((row) =>
        row.sentence.vocabularySuggestions.filter((item) => item.selectedByDefault).map((item) => item.expression),
      ),
    ),
  ].join('\n');
  // The five-table strength scan is only shading, and on a slow device it can take 15s+ while holding
  // IndexedDB; the clip audio a walkthrough needs is read first (`audioLoaded`, declared below).
  const [audioLoaded, setAudioLoaded] = useState(false);
  // Sync's writes and the scan queue behind each other in IndexedDB (iPhone reports: a 24 s scan during a
  // pull, with the page's own reads stalled behind it), so the scan waits for sync to go idle, up to a cap.
  const [syncSettled, setSyncSettled] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void whenSyncIdle(STRENGTH_SYNC_WAIT_MS).then(() => { if (!cancelled) setSyncSettled(true); });
    return () => { cancelled = true; };
  }, []);
  const strengthKnown = useLiveQuery(
    () => (strengthExpressionsKey && audioLoaded && syncSettled ? getStrengthKnownExpressions(strengthExpressionsKey.split('\n')) : undefined),
    [strengthExpressionsKey, audioLoaded, syncSettled],
  );
  const data = useMemo(() => {
    if (!loadedData || !strengthKnown || strengthKnown.size === 0) return loadedData;
    return { ...loadedData, knownExpressions: new Set([...loadedData.knownExpressions, ...strengthKnown]) };
  }, [loadedData, strengthKnown]);

  // Words with no stored gloss or saved meaning are dropped from word help, so gloss the focused sentence's
  // in context once (the live query above picks up the saved result). Offline or signed out leaves it as is.
  useEffect(() => {
    if (!selectedId || !loadedData) return;
    const row = loadedData.rows.find((item) => item.sentence.id === selectedId);
    if (row) void fillSentenceGlosses(row.sentence, loadedData.savedMeanings);
  }, [selectedId, loadedData]);

  // Clip blobs are the heaviest read on this page, so they load on their own: the text renders
  // without waiting for them, and an audio change doesn't re-run the whole data query. Which clips exist is
  // a cheap index-only read; the rows themselves (Blobs) then arrive a few at a time, the focused sentence's
  // first, so a congested IndexedDB (a big sync pull) delays the far end of the episode instead of all of it.
  const audioSentenceKey = (loadedData?.rows ?? []).map((row) => row.sentence.id).join(',');
  const audioKeys = useLiveQuery(async () => {
    if (!audioSentenceKey) return undefined; // rows not loaded yet: stay "unloaded", not "no audio"
    const ids = audioSentenceKey.split(',');
    // The index hands clips back by sentence id (a hash); load them in reading order so Play starts at the top.
    const position = new Map(ids.map((id, index) => [id, index]));
    const keys = await readSentenceAudioKeys(ids);
    return keys.sort((a, b) => position.get(a.sentenceId)! - position.get(b.sentenceId)!);
  }, [audioSentenceKey]);
  const [audioById, setAudioById] = useState<ReadonlyMap<string, SentenceAudio>>(new Map());
  const audioByIdRef = useRef(audioById);
  audioByIdRef.current = audioById;
  // Bumped when a clip's row is rewritten in place (a repair re-download, a re-cut): updating non-indexed fields
  // doesn't re-fire the key list above, so the cached copy is dropped and fetched again.
  const [audioRewrites, setAudioRewrites] = useState(0);
  const audioRewritesRef = useRef(0);
  audioRewritesRef.current = audioRewrites;
  useEffect(() => {
    const table = getDb().sentenceAudio;
    const onUpdating = function (this: { onsuccess?: () => void }, _mods: object, primKey: string) {
      this.onsuccess = () => {
        if (!audioByIdRef.current.has(primKey)) return;
        setAudioById((prev) => {
          const next = new Map(prev);
          next.delete(primKey);
          return next;
        });
        setAudioRewrites((count) => count + 1);
      };
    };
    table.hook('updating', onUpdating as never);
    return () => table.hook('updating').unsubscribe(onUpdating as never);
  }, []);
  const priorityAudioSentencesRef = useRef<string[]>([]);
  priorityAudioSentencesRef.current = [selectedId, lessonSentenceId].filter((id): id is string => Boolean(id));
  useEffect(() => {
    if (!audioKeys) return;
    let cancelled = false;
    const live = new Set(audioKeys.map((key) => key.id));
    setAudioById((prev) => {
      const kept = [...prev].filter(([id]) => live.has(id));
      return kept.length === prev.size ? prev : new Map(kept);
    });
    if (audioKeys.length === 0) {
      setAudioLoaded(true);
      return;
    }
    const priority = new Set(priorityAudioSentencesRef.current);
    const ordered = audioKeys
      .filter((key) => !audioByIdRef.current.has(key.id))
      .sort((a, b) => Number(priority.has(b.sentenceId)) - Number(priority.has(a.sentenceId)));
    if (ordered.length === 0) {
      setAudioLoaded(true);
      return;
    }
    const timer = stepTimer('reader.audio');
    const releaseSyncHold = holdSyncForForegroundRead();
    timer.count('clips', ordered.length);
    void (async () => {
      try {
        // The sentences the learner is on load alone first, so a congested IndexedDB hands back their
        // clips without also waiting on the rest of the first batch.
        const priorityCount = ordered.filter((key) => priority.has(key.sentenceId)).length;
        const rewritesAtStart = audioRewritesRef.current;
        for (let at = 0; at < ordered.length && !cancelled; at += at < priorityCount ? Math.min(priorityCount - at, AUDIO_BATCH) : AUDIO_BATCH) {
          const size = at < priorityCount ? Math.min(priorityCount - at, AUDIO_BATCH) : AUDIO_BATCH;
          const batch = ordered.slice(at, at + size).map((key) => key.id);
          const clips = await watchSlowOperation('clip audio load', readSentenceAudioByIds(batch));
          // A read that finished after the clip list changed is still good (the list changing mid-sync must not
          // throw away a slow read); only a clip rewritten in place meanwhile is stale.
          if (audioRewritesRef.current !== rewritesAtStart) return;
          setAudioById((prev) => {
            const next = new Map(prev);
            for (const clip of clips) next.set(clip.id, clip);
            return next;
          });
          if (at === 0) setAudioLoaded(true); // the walkthrough's own clips come first
          // Let taps and other reads in between batches rather than queueing the next one straight behind.
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      } finally {
        releaseSyncHold();
        timer.done();
      }
    })();
    return () => {
      cancelled = true;
      releaseSyncHold();
    };
  }, [audioKeys, audioRewrites]);
  const audioSentenceIds = useMemo(() => (audioKeys ? new Set(audioKeys.map((key) => key.sentenceId)) : undefined), [audioKeys]);
  const loadedAudioRows = useMemo(() => (audioKeys ? [...audioById.values()] : undefined), [audioKeys, audioById]);
  const audioRows = loadedAudioRows ?? NO_AUDIO_ROWS;

  const openedLessonRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!lessonSentenceId || !data || openedLessonRef.current === lessonSentenceId) return;
    if (lessonChapterId === undefined) return;
    const index = data.rows.findIndex((row) => row.sentence.id === lessonSentenceId);
    if (index < 0) return;
    openedLessonRef.current = lessonSentenceId;
    if (isShadowRoute) setReaderTool({ sentenceId: lessonSentenceId, kind: 'shadow', visitId: createId('visit'), fromSessionStep: true });
    else if (isReadCheckRoute) setReaderTool({ sentenceId: lessonSentenceId, kind: 'recall', visitId: createId('visit'), revealed: false });
    else if (isGrammarCheckRoute) setReaderTool({ sentenceId: lessonSentenceId, kind: 'grammar', visitId: createId('visit') });
    else if (isWordCheckRoute) setReaderTool({ sentenceId: lessonSentenceId, kind: 'meaning', visitId: createId('visit'), expression: checkWord });
    else if (isReadingRoute) toggleReaderTool(data.rows[index]!.sentence, 'reading');
    else if (isTilesRoute || isDictateRoute) toggleReaderTool(data.rows[index]!.sentence, isTilesRoute ? 'tiles' : 'dictate');
    else setWalkthroughId(lessonSentenceId);
    setSelectedId(lessonSentenceId);
    // The chapter layout scrolls on selection (below), keeping the block's top in view.
    if (!chapterMode) setTimeout(() => rowRefs.current[index]?.scrollIntoView({ block: 'center' }), 0);
    // The opener runs once per sentence (openedLessonRef), so the toggleReaderTool closure it captures is current enough.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lessonSentenceId, lessonChapterId, data, isWordCheckRoute, isGrammarCheckRoute, isReadCheckRoute, isShadowRoute, isTilesRoute, isDictateRoute]);

  const focus = useLiveQuery(
    () => getEpisodeFocus(bookId, chapterId).catch(() => null),
    [bookId, chapterId],
  );

  const lessonEvents = useLiveQuery(() => listSentenceLearningEvents(bookId), [bookId]);
  const episodeSentences = useMemo(
    () => (data ? data.rows.map((row, index) => ({ id: row.sentence.id, japanese: row.sentence.japanese, translation: row.sentence.translation, position: index + 1 })) : []),
    [data],
  );
  const preparation = data?.chapter?.preparation;
  const walkthroughFocus: EpisodeFocusTarget[] = useMemo(() => {
    if (!data || !preparation || preparation.targets.length === 0) return focus?.focus ?? [];
    if (isPreparationStale(preparation, data.rows.map((row) => ({ id: row.sentence.id, japanese: row.sentence.japanese })))) {
      return focus?.focus ?? [];
    }
    return preparation.targets
      .filter((target) => target.decision !== 'dismissed')
      .map((target) => ({
        kind: target.kind === 'grammar' ? ('grammar' as const) : ('vocabulary' as const),
        id: target.vocabularyItemId ?? target.grammarPatternId ?? `expression:${target.label}`,
        label: target.label,
        detail: target.learnerNote || target.reason,
        sentenceIds: [...new Set(target.occurrences.map((occurrence) => occurrence.sentenceId))],
        reasons: [target.reason],
        occurrences: target.occurrences.map(({ sentenceId, start, end }) => ({ sentenceId, start, end })),
        preparedKind: target.kind,
      }));
  }, [data, preparation, focus]);

  const matchingSourceId =
    data?.chapter?.sourceId ??
    (data?.book.sourceKey?.startsWith('shadowing:')
      ? data.book.sourceKey.slice('shadowing:'.length)
      : undefined);

  const audioByRow = useMemo(() => {
    if (!data) return [];
    return data.rows.map((row) => {
      const candidates = audioRows.filter(
        (audio) => audio.sentenceId === row.sentence.id,
      );
      return pickSentenceAudio(candidates, data.book.id, matchingSourceId);
    });
  }, [data, audioRows, matchingSourceId]);

  const compareAids = useMemo(() => {
    const map = new Map<string, CompareAids>();
    data?.rows.forEach((row, index) => {
      map.set(row.sentence.id, {
        translation: row.sentence.translation || undefined,
        words: glossableWords(row.sentence.vocabularySuggestions, data.savedMeanings),
        audio: audioByRow[index],
      });
    });
    return map;
  }, [data, audioByRow]);

  useEffect(() => {
    const playing = data?.rows[activeIndex]?.sentence.id;
    if (playing && !spanRef.current) setSelectedId(playing);
  }, [activeIndex, data]);

  // In a chapter the focused row expands and the previous one collapses, so scroll only once that layout is in
  // place (a scroll aimed at the old layout ends up partway down the new block), and put its top under the header.
  const scrolledToIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!chapterMode || !data || !selectedId || scrolledToIdRef.current === selectedId) return;
    const row = rowRefs.current[data.rows.findIndex((item) => item.sentence.id === selectedId)];
    if (!row) return;
    scrolledToIdRef.current = selectedId;
    const headerBottom = document.querySelector('.app-header')?.getBoundingClientRect().bottom ?? 0;
    const { top, bottom } = row.getBoundingClientRect();
    const sessionBarRoom = 112;
    if (top < headerBottom || bottom > window.innerHeight - sessionBarRoom) {
      window.scrollBy({ top: top - headerBottom - 8, behavior: 'smooth' });
    }
  }, [chapterMode, selectedId, data]);

  useEffect(() => {
    if (chapterMode || activeIndex < 0 || singleIndexRef.current !== null) return;
    rowRefs.current[activeIndex]?.scrollIntoView({
      behavior: 'smooth',
      block: 'center',
    });
  }, [chapterMode, activeIndex]);

  useEffect(() =>
    registerReportContext('reader', () => ({
      bookId,
      chapterIdFromUrl: chapterId ?? null,
      chapterLoaded: data?.chapter?.id ?? null,
      chapterDraftCounts: data?.book.chapters.map((item) => ({ id: item.id, structureDrafts: Object.keys(item.structureDrafts ?? {}).length })) ?? null,
      sentenceCount: data?.rows.length ?? null,
      selectedId,
      walkthroughId: walkthroughId ?? null,
      walkthroughSentenceLocal: walkthroughId && data
        ? {
            savedAnalysisChunks: data.chunksBySentence.get(walkthroughId)?.length ?? 0,
            structureDraftChunks: data.structureDrafts[walkthroughId]?.length ?? 0,
          }
        : null,
    })));

  // Which of the focused sentence's words/patterns have no evidence yet, or only shaky evidence (keys by expression / pattern id).
  useEffect(() => {
    if (!chapterMode || !data) return;
    const focusedId = data.rows.some((row) => row.sentence.id === selectedId) ? selectedId : data.rows[0]?.sentence.id;
    if (!focusedId) return;
    const words = data.wordsBySentence.get(focusedId) ?? [];
    const patterns = data.patternsBySentence.get(focusedId) ?? [];
    let cancelled = false;
    void getReaderEvidenceLevels(words.map((word) => word.vocabularyItemId).filter(Boolean), patterns.map((pattern) => pattern.patternId)).then((byId) => {
      if (cancelled) return;
      const levels = new Map<string, EvidenceLevel>();
      for (const word of words) levels.set(`word:${word.expression}`, byId.get(`word:${word.vocabularyItemId}`) ?? 'unchecked');
      for (const pattern of patterns) levels.set(`pattern:${pattern.patternId}`, byId.get(`pattern:${pattern.patternId}`) ?? 'unchecked');
      setEvidence({ sentenceId: focusedId, levels });
    });
    return () => {
      cancelled = true;
    };
  }, [chapterMode, selectedId, data]);

  if (data === undefined) return <p>Loading…</p>;
  if (data === null) return <p>Book not found.</p>;

  const { book, chapter, rows } = data;
  const focusedId = rows.some((row) => row.sentence.id === selectedId) ? selectedId : rows[0]?.sentence.id;
  const focusedIndex = rows.findIndex((row) => row.sentence.id === focusedId);
  const focusedRow = rows[focusedIndex];
  function selectLine(id: string) {
    setSelectedId(id);
    if (walkthroughId && walkthroughId !== id) setWalkthroughId(undefined);
    if (readerTool && readerTool.sentenceId !== id) setReaderTool(undefined);
    setToolNotice(undefined);
  }

  function toggleReaderTool(
    sentence: Sentence,
    kind: 'dictate' | 'meaning' | 'tiles' | 'recall' | 'shadow' | 'reading' | 'grammar',
    knownHasAudio?: boolean,
    /** A follow-up opened from a Read check offer shares that check's visit, so its events group with the offer. */
    sharedVisitId?: string,
  ) {
    if (readerTool?.sentenceId === sentence.id && readerTool.kind === kind) {
      setReaderTool(undefined);
      return;
    }
    setToolNotice(undefined);
    if (kind === 'reading') {
      const readingVisitId = sharedVisitId ?? createId('visit');
      // From a Read check's follow-up (the learner said reading was hard) any weak kanji word will do; the planner
      // step only re-checks a word actually missed.
      void getReadingCheckTarget(sentence, { orWeakest: Boolean(sharedVisitId) }).then((target) => {
        if (target) setReaderTool({ sentenceId: sentence.id, kind, visitId: readingVisitId, ...target });
        else setToolNotice({ sentenceId: sentence.id, text: 'No missed reading left to check in this sentence.' });
      });
      return;
    }
    if (kind === 'dictate' || kind === 'tiles') {
      let hasAudio = knownHasAudio;
      if (hasAudio === undefined && audioSentenceIds?.has(sentence.id)) hasAudio = true;
      if (hasAudio === undefined) {
        // Not in the loaded clips: they may still be loading, or belong to the previous chapter after a route
        // change (a stale list would wrongly report none), so count them directly.
        void getDb()
          .sentenceAudio.where('sentenceId')
          .equals(sentence.id)
          .count()
          .then((count) => toggleReaderTool(sentence, kind, count > 0, sharedVisitId));
        return;
      }
      const reason = tileToolUnavailableReason(sentence, kind, hasAudio);
      if (reason) {
        setReaderTool(undefined);
        setToolNotice({ sentenceId: sentence.id, text: reason, missingAudio: !hasAudio });
        return;
      }
    }
    const visitId = sharedVisitId ?? createId('visit');
    if (kind === 'meaning' || kind === 'grammar') {
      setReaderTool({ sentenceId: sentence.id, kind, visitId });
      return;
    }
    if (kind === 'shadow') {
      // The shadowing panel owns audio and the microphone; stop the reader's own playback first.
      native.stop();
      setReaderTool({ sentenceId: sentence.id, kind, visitId });
      return;
    }
    if (kind === 'recall') {
      setReaderTool({ sentenceId: sentence.id, kind, visitId, revealed: false });
      return;
    }
    if (kind === 'tiles') {
      const puzzle = buildCheckPuzzle(sentence, visitId);
      if (puzzle) setReaderTool({ sentenceId: sentence.id, kind, visitId, puzzle, progress: EMPTY_EAR_TILES_PROGRESS });
      return;
    }
    // Blank the phrase holding the sentence's weakest word, so the listening step also works that word.
    void getWordMeaningCheckTarget(sentence, READER_STRENGTH_CACHE_MS)
      .catch(() => undefined)
      .then((word) => {
        const tile = (word ? dictationTileContaining(sentence, word.start) : null) ?? nextDictationTile(sentence, 0);
        if (tile !== null) setReaderTool({ sentenceId: sentence.id, kind, tile, visitId });
      });
  }

  /** One tile tap; a finished round feeds the particle skill's gloss log exactly like the pre-walkthrough check. */
  function tapReaderTile(tool: Extract<NonNullable<typeof readerTool>, { kind: 'tiles' }>, tileId: string) {
    const next = tapEarTile(tool.puzzle, tool.progress, tileId);
    if (next === tool.progress) return;
    setReaderTool({ ...tool, progress: next });
    if (earTilesDone(tool.puzzle, next)) {
      // The round's result as listening evidence: slips decide the outcome, nothing is rated.
      void logSentenceLearningEvent({
        id: createId('sl_event'),
        visitId: tool.visitId,
        action: 'target_practice',
        sentenceId: tool.sentenceId,
        bookId,
        chapterId,
        target: { kind: 'expression', key: earTilesTargetKey(tool.sentenceId), label: 'Ear tiles' },
        support: 'target_masked',
        outcome: earTilesOutcome(next.wrongTaps.length),
        quietMode: settings?.quietMode ?? false,
        inventoryRevision: preparation?.sentenceFingerprint,
      });
      for (const decision of particleGlossDecisions(tool.puzzle, next.wrongTaps, { visitId: tool.visitId, sentenceId: tool.sentenceId })) {
        void logGlossDecision({ ...decision, bookId });
      }
    }
  }

  /** Whether a word's reading / meaning was hidden from the learner on this sentence right now (decides recall vs recognition). */
  function wordHelpHidden(sentence: Sentence, word: ReaderWord): { readingHidden: boolean; meaningHidden: boolean } {
    const known = data?.knownExpressions.has(word.expression) ?? false;
    const readingHidden = displayMode === 'plain' || (displayMode === 'new' && known);
    const help = sentenceWordHelp(sentence.vocabularySuggestions, data?.knownExpressions ?? new Set(), data?.savedMeanings);
    const override = wordHelpOverride.get(sentence.id);
    const shown = override === 'all' ? help.allWords : override === 'none' ? [] : help.newWords;
    const meaningHidden = !shown.some((item) => item.expression === word.expression);
    return { readingHidden, meaningHidden };
  }

  /** A tap is now some evidence: an unchecked item becomes shaky at once (never solid; the next load decides). */
  function noteEvidence(sentenceId: string, key: string) {
    setEvidence((current) => {
      if (current?.sentenceId !== sentenceId || current.levels.get(key) !== 'unchecked') return current;
      return { sentenceId, levels: new Map(current.levels).set(key, 'shaky') };
    });
  }

  /** The learner's own "I knew it / I didn't" on one facet of a word they tapped: evidence only, never a rating. */
  async function recordWordFeedback(
    sentenceId: string,
    visitId: string,
    word: ReaderWord,
    facet: 'reading' | 'meaning',
    hidden: boolean,
    outcome: ReaderToolOutcome,
  ) {
    // Evidence is keyed by vocabulary item; make just that item (no link, no card) when the word has none yet.
    const vocabularyItemId = word.vocabularyItemId || (await ensureVocabularyItem(word.expression, word.reading, { meaning: word.meaning })).id;
    noteEvidence(sentenceId, `word:${word.expression}`);
    void logSentenceLearningEvent({
      id: createId('sl_event'),
      visitId,
      action: 'target_practice',
      sentenceId,
      bookId,
      chapterId,
      target: {
        kind: 'vocabulary',
        key: facet === 'reading' ? readingFeedbackTargetKey(vocabularyItemId) : meaningCheckTargetKey(vocabularyItemId),
        label: word.surface,
      },
      support: hidden ? 'target_masked' : 'explanation_hidden',
      outcome,
      assessmentSource: 'self',
      quietMode: settings?.quietMode ?? false,
      inventoryRevision: preparation?.sentenceFingerprint,
    });
  }

  function toggleWordFeedback(sentence: Sentence, word: ReaderWord) {
    setToolNotice(undefined);
    if (tappedWord?.sentenceId === sentence.id && tappedWord.expression === word.expression) {
      setTappedWord(undefined);
      return;
    }
    setTappedPattern(undefined);
    setTappedWord({ sentenceId: sentence.id, expression: word.expression, visitId: createId('visit') });
  }

  function togglePatternFeedback(sentence: Sentence, pattern: ReaderPattern) {
    setToolNotice(undefined);
    if (tappedPattern?.sentenceId === sentence.id && tappedPattern.patternId === pattern.patternId) {
      setTappedPattern(undefined);
      return;
    }
    setTappedWord(undefined);
    setTappedPattern({ sentenceId: sentence.id, patternId: pattern.patternId, visitId: createId('visit') });
  }

  /** The learner's own call on a grammar pattern: evidence only. The pattern is not explained on screen when they judge. */
  function recordPatternFeedback(sentenceId: string, visitId: string, pattern: ReaderPattern, facet: 'spot' | 'use', outcome: ReaderToolOutcome) {
    markAnswered(visitId);
    noteEvidence(sentenceId, `pattern:${pattern.patternId}`);
    void logSentenceLearningEvent({
      id: createId('sl_event'),
      visitId,
      action: 'target_practice',
      sentenceId,
      bookId,
      chapterId,
      target: { kind: 'grammar', key: grammarFeedbackTargetKey(pattern.patternId, facet), label: pattern.name },
      support: 'target_masked',
      outcome,
      assessmentSource: 'self',
      quietMode: settings?.quietMode ?? false,
      inventoryRevision: preparation?.sentenceFingerprint,
    });
  }

  /** One line under the focused sentence naming its words/patterns with no evidence yet, or null. */
  function evidenceHint(sentence: Sentence) {
    if (!chapterMode || sentence.id !== focusedId || evidence?.sentenceId !== sentence.id || wordTapsBlocked(sentence.id)) return null;
    const words = data?.wordsBySentence.get(sentence.id) ?? [];
    const patterns = data?.patternsBySentence.get(sentence.id) ?? [];
    const unchecked = [
      ...words.filter((word) => evidence.levels.get(`word:${word.expression}`) === 'unchecked').map((word) => word.surface),
      ...patterns.filter((pattern) => evidence.levels.get(`pattern:${pattern.patternId}`) === 'unchecked').map((pattern) => pattern.name),
    ];
    if (unchecked.length === 0) return null;
    return (
      <p className="reader-evidence-hint" data-testid="reader-evidence-hint">
        Not checked yet: {unchecked.join('、')} — tap the amber underlines to tell me if you know them.
      </p>
    );
  }

  /** The tap-a-pattern feedback panel for a sentence, or null. */
  function patternFeedbackPanel(sentence: Sentence) {
    if (tappedPattern?.sentenceId !== sentence.id || wordTapsBlocked(sentence.id)) return null;
    const pattern = (data?.patternsBySentence.get(sentence.id) ?? []).find((item) => item.patternId === tappedPattern.patternId);
    if (!pattern) return null;
    return (
      <PatternFeedbackPanel
        key={`${tappedPattern.visitId}:${pattern.patternId}`}
        pattern={pattern}
        sentence={{ id: sentence.id, japanese: sentence.japanese }}
        onRecord={(facet, outcome) => recordPatternFeedback(sentence.id, tappedPattern.visitId, pattern, facet, outcome)}
        onClose={() => setTappedPattern(undefined)}
      />
    );
  }

  /** Whether a tool that would give a word away is open on the sentence (taps are then ignored). */
  function wordTapsBlocked(sentenceId: string): boolean {
    const tool = readerTool?.sentenceId === sentenceId ? readerTool : undefined;
    return tool?.kind === 'meaning' || tool?.kind === 'reading' || tool?.kind === 'grammar' || tool?.kind === 'tiles' || tool?.kind === 'dictate' || (tool?.kind === 'recall' && !tool.revealed);
  }

  /** The tap-a-word feedback panel for a sentence, or null. */
  function wordFeedbackPanel(sentence: Sentence) {
    if (tappedWord?.sentenceId !== sentence.id || wordTapsBlocked(sentence.id)) return null;
    const word = (data?.wordsBySentence.get(sentence.id) ?? []).find((item) => item.expression === tappedWord.expression);
    if (!word) return null;
    const hidden = wordHelpHidden(sentence, word);
    return (
      <WordFeedbackPanel
        key={`${tappedWord.visitId}:${word.expression}`}
        word={word}
        readingHidden={hidden.readingHidden}
        meaningHidden={hidden.meaningHidden}
        onRecord={(facet, outcome) =>
          recordWordFeedback(sentence.id, tappedWord.visitId, word, facet, facet === 'reading' ? hidden.readingHidden : hidden.meaningHidden, outcome)
        }
        onShadowPhrase={
          audioSentenceIds?.has(sentence.id) && !settings?.quietMode
            ? () => {
                // The shadowing tool opens on this word's phrase; its ratings log under the same visit as the word feedback.
                native.stop();
                setTappedWord(undefined);
                setReaderTool({ sentenceId: sentence.id, kind: 'shadow', visitId: tappedWord.visitId, focusSurface: word.surface });
              }
            : undefined
        }
        onClose={() => setTappedWord(undefined)}
      />
    );
  }

  /** A Read check's self-judged call: the same `gist_check` evidence the walkthrough logs, so the sentence journey and its spacing see it. */
  function recordReadCheck(sentenceId: string, visitId: string, outcome: ReaderToolOutcome) {
    void logSentenceLearningEvent({
      id: createId('sl_event'),
      visitId,
      action: 'gist_check',
      sentenceId,
      bookId,
      chapterId,
      outcome,
      assessmentSource: 'self',
      quietMode: settings?.quietMode ?? false,
      inventoryRevision: preparation?.sentenceFingerprint,
    });
  }

  /**
   * After a Read check ends in "needed help", pick one follow-up that can open on this sentence and log
   * that it was offered (a random share are baseline draws, see `followUpOffer.ts`). Null when none can.
   */
  async function offerFollowUp(sentence: Sentence, hasAudio: boolean, visitId: string, cause?: FollowUpCause): Promise<FollowUpChoice | null> {
    const available: FollowUpTool[] = ['meaning'];
    if (tileToolUnavailableReason(sentence, 'tiles', hasAudio) === null) available.push('tiles');
    if (tileToolUnavailableReason(sentence, 'dictate', hasAudio) === null) available.push('dictate');
    if (hasAudio) available.push('shadow');
    if (cause === 'reading' && (await getReadingCheckTarget(sentence, { orWeakest: true }).catch(() => null))) available.push('reading');
    if (cause === 'grammar' && (data?.patternsBySentence.get(sentence.id)?.length ?? 0) > 0) available.push('grammar');
    // A content word that is not yet known by strength is the weak-word signal that puts Word check first.
    const weakWord = (data?.wordsBySentence.get(sentence.id) ?? []).some((word) => !data?.knownExpressions.has(word.expression));
    // A named cause decides the tool; when nothing can answer it (or no cause), the rule and random draw apply as before.
    const choice =
      (cause ? chooseFollowUpForCause({ available, cause }) : null) ??
      chooseFollowUp({ available: available.filter((tool) => tool !== 'reading' && tool !== 'grammar'), weakWord, draw: Math.random(), pick: Math.random() });
    if (!choice) return null;
    void logSentenceLearningEvent({
      id: createId('sl_event'),
      visitId,
      action: 'follow_up_offer',
      sentenceId: sentence.id,
      bookId,
      chapterId,
      target: { kind: 'expression', key: `followup:${choice.tool}:${choice.source}`, label: FOLLOW_UP_ASPECT[choice.tool] },
      quietMode: settings?.quietMode ?? false,
      inventoryRevision: preparation?.sentenceFingerprint,
    });
    return choice;
  }

  /** The learner's own call from a reader tool, logged like every other lesson practice: evidence, never a rating. */
  /** Visits whose check has been answered (Got it / Needed help): the translation and word list come back for them. */
  function markAnswered(visitId: string) {
    setAnsweredVisits((prev) => (prev.has(visitId) ? prev : new Set(prev).add(visitId)));
  }

  function recordReaderTool(
    sentenceId: string,
    visitId: string,
    target: { kind: 'vocabulary' | 'expression'; key: string; label: string },
    outcome: ReaderToolOutcome,
  ) {
    markAnswered(visitId);
    void logSentenceLearningEvent({
      id: createId('sl_event'),
      visitId,
      action: 'target_practice',
      sentenceId,
      bookId,
      chapterId,
      target,
      support: 'target_masked',
      outcome,
      assessmentSource: 'self',
      quietMode: settings?.quietMode ?? false,
      inventoryRevision: preparation?.sentenceFingerprint,
    });
  }
  function translationDefaultShown(sentence: Sentence) {
    const help = sentenceWordHelp(sentence.vocabularySuggestions, data!.knownExpressions, data!.savedMeanings);
    return help.total > 0 && help.unknownCount * 2 > help.total;
  }

  function findNextPlayable(fromIndex: number): number {
    for (let i = fromIndex; i < audioByRow.length; i += 1) {
      if (audioByRow[i]) return i;
    }
    return -1;
  }

  /** `single` plays just this sentence (stopping, or looping, at its end); `span` plays a sentence range while the focused sentence (and its controls) stays put. */
  function playFrom(index: number, single = false, loop = loopSentence, span?: { start: number; end: number; focus: number }) {
    const audio = audioByRow[index];
    if (!audio) return;
    setActiveIndex(index);
    singleIndexRef.current = single ? index : span ? span.focus : null;
    spanRef.current = span ? { start: span.start, end: span.end } : null;
    void native.play(audio, playbackRate, {
      loop: single && loop,
      onEnded: () => {
        if (single) {
          setActiveIndex(-1);
          return;
        }
        const next = findNextPlayable(index + 1);
        if (span) {
          if (next !== -1 && next <= span.end) {
            playFrom(next, false, loop, span);
            return;
          }
          const first = loop ? findNextPlayable(span.start) : -1;
          if (first !== -1 && first <= span.end) {
            playFrom(first, false, loop, span);
            return;
          }
          spanRef.current = null;
          setActiveIndex(-1);
          return;
        }
        if (next === -1) {
          // Whole-sequence loop: wrap to the first playable line (the episode, or the book when no chapter is selected).
          const first = loopAllRef.current ? findNextPlayable(0) : -1;
          if (first !== -1) {
            playFrom(first);
            return;
          }
          setActiveIndex(-1);
          return;
        }
        playFrom(next);
      },
    });
  }

  /** Plays one sentence plus the chosen number of neighbours before/after it. */
  function playSentence(index: number, loop = loopSentence) {
    const start = Math.max(0, index - contextBefore);
    const end = Math.min(audioByRow.length - 1, index + contextAfter);
    if (start === end) {
      playFrom(index, true, loop);
      return;
    }
    const first = findNextPlayable(start);
    if (first === -1 || first > end) return;
    playFrom(first, false, loop, { start, end, focus: index });
  }

  const currentAudio = activeIndex >= 0 ? audioByRow[activeIndex] : undefined;
  const isSequencePlaying =
    native.isPlaying && !!currentAudio && native.activeItemId === currentAudio.id;
  const firstPlayable = findNextPlayable(0);

  function toggleSentencePlay(index: number) {
    if (isSequencePlaying && singleIndexRef.current === index) native.stop();
    else playSentence(index);
  }

  function toggleLoop() {
    const next = !loopSentence;
    setLoopSentence(next);
    if (isSequencePlaying && singleIndexRef.current !== null) playSentence(singleIndexRef.current, next);
  }

  function toggleSequence() {
    if (isSequencePlaying) {
      native.stop();
      return;
    }
    const start = activeIndex >= 0 ? activeIndex : firstPlayable;
    if (start === -1) return;
    playFrom(start);
  }

  function toggleTranslation(sentenceId: string) {
    setRevealedTranslations((prev) => {
      const next = new Set(prev);
      if (next.has(sentenceId)) next.delete(sentenceId);
      else next.add(sentenceId);
      return next;
    });
  }

  function toggleStructure(sentenceId: string) {
    setRevealedStructures((prev) => {
      const next = new Set(prev);
      if (next.has(sentenceId)) next.delete(sentenceId);
      else next.add(sentenceId);
      return next;
    });
  }

  function sentenceLine(sentence: Sentence, isActive: boolean, audio?: SentenceAudio) {
    const newWordRuby =
      displayMode === 'new'
        ? newWordSegments(sentence.japanese, sentence.inlineReading, sentence.vocabularySuggestions, data?.knownExpressions ?? new Set())
        : null;
    // On the selected sentence each content word is itself the "did you know it" button.
    const words = chapterMode && sentence.id === focusedId && !wordTapsBlocked(sentence.id) ? data?.wordsBySentence.get(sentence.id) ?? [] : [];
    const wordAt = (token: { text: string }) => words.find((word) => word.surface === token.text);
    const patterns = chapterMode && sentence.id === focusedId && !wordTapsBlocked(sentence.id) ? data?.patternsBySentence.get(sentence.id) ?? [] : [];
    const tappable = (words.length > 0 || patterns.length > 0) && (displayMode === 'plain' || displayMode === 'new' || displayMode === 'furigana');
    if (tappable || ((displayMode === 'plain' || displayMode === 'new') && isActive && audio)) {
      const ruby =
        displayMode === 'furigana'
          ? newWordSegments(sentence.japanese, sentence.inlineReading, sentence.vocabularySuggestions, new Set())
          : newWordRuby;
      if (displayMode !== 'furigana' || ruby) {
        const selectedWord = tappedWord?.sentenceId === sentence.id ? words.find((word) => word.expression === tappedWord.expression) : undefined;
        return (
          <KaraokeSentenceText
            japanese={sentence.japanese}
            vocabularySuggestions={sentence.vocabularySuggestions}
            targetVocabulary={sentence.targetVocabulary}
            rubySegments={ruby ?? undefined}
            isWordTappable={tappable ? (token) => wordAt(token) !== undefined : undefined}
            onWordTap={tappable ? (token) => { const word = wordAt(token); if (word) toggleWordFeedback(sentence, word); } : undefined}
            selectedWordStart={selectedWord ? sentence.japanese.indexOf(selectedWord.surface) : undefined}
            patternSpans={tappable ? patterns.map((item) => ({ id: item.patternId, start: item.start, end: item.end })) : undefined}
            onPatternTap={tappable ? (id) => { const pattern = patterns.find((item) => item.patternId === id); if (pattern) togglePatternFeedback(sentence, pattern); } : undefined}
            selectedPatternId={tappedPattern?.sentenceId === sentence.id ? tappedPattern.patternId : undefined}
            evidenceOf={
              tappable && evidence?.sentenceId === sentence.id
                ? (token, patternId) => evidence.levels.get(patternId ? `pattern:${patternId}` : `word:${wordAt(token)?.expression}`)
                : undefined
            }
          />
        );
      }
    }
    if (newWordRuby) {
      return (
        <div className="jp jp-lg" lang="ja">
          {newWordRuby.map((segment, index) =>
            segment.kind === 'ruby' && segment.reading ? (
              <ruby key={index}>
                {segment.base}
                <rp>(</rp>
                <rt>{segment.reading}</rt>
                <rp>)</rp>
              </ruby>
            ) : (
              <span key={index}>{segment.base}</span>
            ),
          )}
        </div>
      );
    }
    if (displayMode === 'furigana') {
      return (
        <div className="jp jp-lg">
          <FuriganaText text={sentence.inlineReading || sentence.japanese} />
        </div>
      );
    }
    if (displayMode === 'reading') {
      return <div className="jp jp-lg">{sentence.readingOnly || sentence.japanese}</div>;
    }
    return <div className="jp jp-lg">{sentence.japanese}</div>;
  }

  /** The study tools for one sentence, as icon buttons for the side rail. */
  function studyToolButtons(sentence: Sentence) {
    const open = (kind: NonNullable<typeof readerTool>['kind']) => readerTool?.sentenceId === sentence.id && readerTool.kind === kind;
    const items: Array<{ label: string; glyph: string; title: string; pressed: boolean; onClick: () => void }> = [
      { label: 'Walk through', glyph: '🚶', title: 'Walk through this sentence', pressed: walkthroughId === sentence.id,
        onClick: () => setWalkthroughId(walkthroughId === sentence.id ? undefined : sentence.id) },
      { label: 'Dictation', glyph: '🎧', title: 'Dictation: type a blanked phrase from what you hear', pressed: open('dictate'), onClick: () => toggleReaderTool(sentence, 'dictate') },
      { label: 'Shadowing', glyph: '🎙', title: 'Shadowing: loop, record and compare your pitch', pressed: open('shadow'), onClick: () => toggleReaderTool(sentence, 'shadow') },
      { label: 'Read check', glyph: '📖', title: 'Read check: read it unaided, then judge yourself', pressed: open('recall'), onClick: () => toggleReaderTool(sentence, 'recall') },
      { label: 'Ear tiles', glyph: '🧩', title: 'Ear tiles: rebuild the sentence from what you hear', pressed: open('tiles'), onClick: () => toggleReaderTool(sentence, 'tiles') },
      { label: 'Word check', glyph: '💭', title: "Word check: recall a word's meaning", pressed: open('meaning'), onClick: () => toggleReaderTool(sentence, 'meaning') },
    ];
    return items.map((item) => (
      <button
        key={item.label}
        type="button"
        className="icon-button"
        aria-pressed={item.pressed}
        aria-label={item.label}
        title={item.title}
        onClick={item.onClick}
      >
        {item.glyph}
      </button>
    ));
  }

  function playbackBar(index: number, audio: SentenceAudio) {
    const playing = isSequencePlaying && singleIndexRef.current === index;
    const sourceUrl = audio.sourceUrl ?? book.sourceUrl;
    const counts = [0, 1, 2, 3];
    return (
      <div className="stack" style={{ gap: '0.3rem' }}>
        <div className="row" style={{ gap: '0.3rem', alignItems: 'center' }} role="toolbar" aria-label="Playback">
          <button type="button" className="icon-button" aria-label={playing ? 'Stop' : 'Play sentence'}
            title={playing ? 'Stop' : 'Play this sentence'} onClick={() => toggleSentencePlay(index)}>{playing ? '⏸' : '▶'}</button>
          <button type="button" className="icon-button" aria-pressed={loopSentence}
            aria-label={loopSentence ? 'Loop on' : 'Loop off'} title={loopSentence ? 'Loop: on' : 'Loop: off'}
            onClick={toggleLoop}>🔁</button>
          <button type="button" className="icon-button" aria-pressed={barMenuOpen} aria-expanded={barMenuOpen}
            aria-label="More playback options" title="Sentences of context"
            onClick={() => setBarMenuOpen((open) => !open)}>⋯</button>
          {contextBefore > 0 || contextAfter > 0 ? (
            <span className="muted" style={{ fontSize: '0.8em' }}>−{contextBefore} / +{contextAfter}</span>
          ) : null}
        </div>
        <div className="row" style={{ gap: '0.3rem', flexWrap: 'wrap', alignItems: 'center' }}>
          {sourceUrl ? <SentenceAudioAdjuster audio={audio} sourceUrl={sourceUrl} /> : null}
          <ReloadSentenceAudioButton sentenceId={audio.sentenceId} needed={audio.blob.size === 0} />
        </div>
        {barMenuOpen ? (
          <div className="stack" style={{ gap: '0.4rem' }}>
            <div className="row" style={{ gap: '0.6rem', flexWrap: 'wrap', alignItems: 'center' }}>
              <label className="row" style={{ gap: '0.3rem' }}>
                <span className="muted">Before</span>
                <select aria-label="Sentences to play before" value={contextBefore} onChange={(event) => setContextBefore(Number(event.target.value))}>
                  {counts.map((n) => <option key={n} value={n}>{n}</option>)}
                </select>
              </label>
              <label className="row" style={{ gap: '0.3rem' }}>
                <span className="muted">After</span>
                <select aria-label="Sentences to play after" value={contextAfter} onChange={(event) => setContextAfter(Number(event.target.value))}>
                  {counts.map((n) => <option key={n} value={n}>{n}</option>)}
                </select>
              </label>
            </div>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
        <div>
          <h2 style={{ margin: 0 }}>{chapter ? chapter.title : chapterId ? 'Sentences without an episode' : book.title}</h2>
          {chapter || chapterId ? <p className="muted" style={{ margin: 0 }}>{book.title}</p> : null}
        </div>
        <Link to={`/books/${bookId}`}>Back to book</Link>
      </div>
      {chapterId && !chapter ? (
        <p className="muted" role="status" style={{ margin: 0 }}>
          This episode is no longer listed in the book, so these sentences are shown on their own. They can be moved into an episode from the book page.
        </p>
      ) : null}
      {lessonSentenceId && lessonChapterId !== undefined && rows.length > 0 && !rows.some((row) => row.sentence.id === lessonSentenceId) ? (
        <p className="muted" role="status" style={{ margin: 0 }}>
          That sentence isn&rsquo;t in this {chapter ? 'episode' : 'book'}&rsquo;s list, so it can&rsquo;t be opened here.
        </p>
      ) : null}
      <p className="muted" style={{ margin: 0 }}>
        Just for comprehensible-input practice — not scored, not scheduled.
        Play through and see how much you can follow.
      </p>
      <div className="row">
        <button
          type="button"
          className="primary"
          disabled={firstPlayable === -1}
          onClick={toggleSequence}
        >
          {isSequencePlaying ? '⏸ Stop' : activeIndex >= 0 ? '▶ Resume' : '▶ Play'}
        </button>
        <button
          type="button"
          className="icon-button"
          aria-pressed={loopAll}
          aria-label={loopAll ? `Loop ${chapter ? 'episode' : 'book'}: on` : `Loop ${chapter ? 'episode' : 'book'}: off`}
          title={`Loop ${chapter ? 'this episode' : 'the whole book'}: ${loopAll ? 'on' : 'off'}`}
          onClick={() => setLoopAll((value) => !value)}
        >
          🔁
        </button>
        <label>
          Speed
          <select
            value={playbackRate}
            onChange={(event) => setPlaybackRate(Number(event.target.value))}
          >
            {PLAYBACK_SPEEDS.map((value) => (
              <option key={value} value={value}>
                {value === 1 ? '1× (normal)' : `${value}×`}
              </option>
            ))}
          </select>
        </label>
        <label>
          Text
          <select
            value={displayMode}
            onChange={(event) => setDisplayMode(event.target.value as ReaderTextMode)}
          >
            <option value="new">Furigana on new words</option>
            <option value="plain">Plain Japanese</option>
            <option value="furigana">Furigana</option>
            <option value="reading">Reading-only</option>
          </select>
        </label>
      </div>
      {focus && (focus.focus.length > 0 || focus.glossOnly.length > 0) ? (
        <details className="episode-focus">
          <summary>Suggested focus for this {chapter ? 'episode' : 'book'}</summary>
          <p className="muted">
            A draft from what recurs across the whole {chapter ? 'episode' : 'book'}. Optional: nothing here gates
            reading, and nothing is scheduled.
          </p>
          <ul>
            {focus.focus.map((target) => (
              <li key={`${target.kind}:${target.id}`}>
                <strong className="jp">{target.label}</strong>
                <span className="muted"> ({target.kind === 'grammar' ? 'grammar' : 'word'}) {target.detail}</span>
                <div className="muted">{target.reasons.join(' · ')}</div>
              </li>
            ))}
          </ul>
          {focus.glossOnly.length > 0 ? (
            <p className="muted">
              Gloss only (interchangeable discourse wording):{' '}
              <span className="jp">{focus.glossOnly.map((item) => item.label).join('、')}</span>
            </p>
          ) : null}
        </details>
      ) : null}
      {walkthroughFocus.length > 0 ? (
        <p style={{ margin: 0 }} aria-label="Episode focus">
          <span className="muted">Worth noticing across this {chapter ? 'episode' : 'book'}: </span>
          <span className="jp">{walkthroughFocus.map((target) => target.label).join('、')}</span>
        </p>
      ) : null}
      {(() => {
        const inThis = new Set(data.rows.map((row) => row.sentence.id));
        const ready = sentencesReadyToRevisit(lessonEvents ?? []).filter((id) => inThis.has(id));
        return ready.length > 0 ? (
          <div className="stack" style={{ gap: '0.25rem' }} aria-label="Ready for a fresh try">
            <span className="muted">
              Ready for a fresh try ({ready.length}): you walked through {ready.length === 1 ? 'this sentence' : 'these sentences'} on an earlier day.
              Try saying {ready.length === 1 ? 'it' : 'them'} from the meaning alone, with no cues. A suggestion, not a schedule.
            </span>
            <div className="row" style={{ gap: '0.35rem', flexWrap: 'wrap' }}>
              {ready.slice(0, 5).map((id) => {
                const index = data.rows.findIndex((row) => row.sentence.id === id);
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => {
                      setWalkthroughId(id);
                      rowRefs.current[index]?.scrollIntoView({ block: 'center' });
                    }}
                  >
                    Sentence {index + 1}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null;
      })()}
      {searchParams.get('imported') === '1' ? (
        <p className="muted" role="note" style={{ margin: 0 }}>
          Just imported. Optional: run <code>npm run validate:sentence-transcripts -- --book {bookId}</code> to check these
          transcripts against a fresh ASR pass.
        </p>
      ) : null}
      {(() => {
        const packChapterId = chapterId && chapter ? chapterId : !chapterId && book.chapters.length === 1 ? book.chapters[0]!.id : undefined;
        return packChapterId ? <EpisodePreparationPanel bookId={bookId} chapterId={packChapterId} defaultOpen={searchParams.get('pack') === '1'} /> : null;
      })()}
      {!chapterId && book.chapters.length === 0 && rows.length > 0 ? (
        <div className="row" style={{ flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            onClick={() =>
              void ensureDefaultBookChapter(bookId).then((id) => {
                if (id) navigate(`/books/${bookId}/read?chapter=${encodeURIComponent(id)}&pack=1`);
              })
            }
          >
            Prepare this book (optional)
          </button>
          <span className="muted">Puts every sentence into one &ldquo;Whole book&rdquo; chapter so episode focus and translations can be prepared.</span>
        </div>
      ) : null}
      {firstPlayable !== -1 ? null : !audioKeys || audioKeys.length > 0 ? (
        <p className="muted" role="status">Loading audio…</p>
      ) : (
        <p className="muted">No native audio for this {chapter ? 'chapter' : 'book'} yet.</p>
      )}
      <div className="row" style={{ alignItems: 'center' }}>
        <label>
          Layout
          <select value={chapterMode ? 'chapter' : 'original'} onChange={(event) => changeLayout(event.target.value === 'chapter')}>
            <option value="chapter">Chapter + icons</option>
            <option value="original">Original · rows</option>
          </select>
        </label>
      </div>
      {chapterMode ? (
        <p className="muted" style={{ margin: 0, fontSize: '0.85rem' }}>
          Tap a sentence to select it; the study tools act on the selected sentence.
        </p>
      ) : null}
      <div className={chapterMode ? 'gloss-workbench gloss-workbench--side' : undefined}>
      <div className="stack reader-book">
        {rows.map((row, index) => {
          const audio = audioByRow[index];
          const isActive = index === activeIndex;
          if (chapterMode && row.sentence.id !== focusedId) {
            return (
              <div
                key={row.membership.id}
                ref={(el) => {
                  rowRefs.current[index] = el;
                }}
                className={`reader-line${isActive ? ' reader-row-active' : ''}`}
                role="button"
                tabIndex={0}
                title="Select this sentence"
                onClick={() => selectLine(row.sentence.id)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    selectLine(row.sentence.id);
                  }
                }}
              >
                {sentenceLine(row.sentence, isActive, audio)}
              </div>
            );
          }
          return (
            <div
              key={row.membership.id}
              ref={(el) => {
                rowRefs.current[index] = el;
              }}
              className={`panel${isActive ? ' reader-row-active' : ''}${chapterMode ? ' reader-focused' : ''}`}
            >
              <div className="row" style={{ alignItems: 'flex-start' }}>
                {audio && !chapterMode ? (
                  <button
                    type="button"
                    className="speak-button compact"
                    aria-label={isActive && isSequencePlaying ? 'Stop' : chapterMode ? 'Play sentence' : 'Play from here'}
                    onClick={() =>
                      isActive && isSequencePlaying ? native.stop() : playFrom(index, chapterMode)
                    }
                  >
                    {isActive && isSequencePlaying ? '⏸' : '▶'}
                  </button>
                ) : null}
                <div className="stack" style={{ flex: 1, gap: '0.35rem' }}>
                  {chapterMode && audio ? playbackBar(index, audio) : chapterMode && audioSentenceIds?.has(row.sentence.id) ? (
                    <span className="muted" role="status" style={{ fontSize: '0.8em' }}>Loading audio…</span>
                  ) : null}
                  {(() => {
                    if (readerTool?.kind === 'tiles' && readerTool.sentenceId === row.sentence.id) {
                      return <EarTilesSlots puzzle={readerTool.puzzle} progress={readerTool.progress} />;
                    }
                    // Unrevealed Read check: the plain sentence only, whatever the text mode shows.
                    if (readerTool?.kind === 'recall' && !readerTool.revealed && readerTool.sentenceId === row.sentence.id) {
                      return <div className="jp jp-lg" lang="ja">{row.sentence.japanese}</div>;
                    }
                    if (readerTool?.kind === 'reading' && readerTool.sentenceId === row.sentence.id) {
                      return <ReadingCheckLine tile={readerTool.tile} />;
                    }
                    // The Write check asks for this Japanese from memory, so the line stays out of sight until it is done.
                    if (writeCheckId === row.sentence.id) return null;
                    const dictating = readerTool?.kind === 'dictate' && readerTool.sentenceId === row.sentence.id;
                    const tile = dictating ? buildTileDictation(row.sentence, readerTool.tile) : null;
                    return tile ? <DictationBlankLine tile={tile} /> : sentenceLine(row.sentence, isActive, audio);
                  })()}
                  {writeCheckId === row.sentence.id ? null : evidenceHint(row.sentence)}
                  {walkthroughId === row.sentence.id ? null : wordFeedbackPanel(row.sentence)}
                  {walkthroughId === row.sentence.id ? null : patternFeedbackPanel(row.sentence)}
                  {(() => {
                    if (readerTool?.sentenceId !== row.sentence.id) return null;
                    if (readerTool.kind === 'dictate') {
                      const tile = buildTileDictation(row.sentence, readerTool.tile);
                      if (!tile) return null;
                      const tool = readerTool;
                      return (
                        <DictationBlankPanel
                          key={`${tool.visitId}:${tool.tile}`}
                          tile={tile}
                          hasAudio={Boolean(audio)}
                          playing={isSequencePlaying && singleIndexRef.current === index}
                          onPlay={() => toggleSentencePlay(index)}
                          onAnotherPhrase={() => {
                            const next = nextDictationTile(row.sentence, tool.tile + 1);
                            if (next !== null) setReaderTool({ ...tool, tile: next });
                          }}
                          onRecord={(outcome) =>
                            recordReaderTool(
                              row.sentence.id,
                              tool.visitId,
                              { kind: 'expression', key: `dictation:${row.sentence.id}:${tool.tile}`, label: tile.text },
                              outcome,
                            )
                          }
                          onClose={() => setReaderTool(undefined)}
                        />
                      );
                    }
                    if (readerTool.kind === 'reading') {
                      const tool = readerTool;
                      return (
                        <ReadingCheckPanel
                          key={tool.visitId}
                          tile={tool.tile}
                          surface={tool.surface}
                          picked={Boolean(tool.word)}
                          hasAudio={Boolean(audio)}
                          playing={isSequencePlaying && singleIndexRef.current === index}
                          onPlay={() => toggleSentencePlay(index)}
                          onRecord={(outcome) => {
                            // Word evidence first (recall: the reading was hidden), then the marker that spaces the next check.
                            // A word picked as the weakest may have no vocabulary item yet; make just that item (no link, no card).
                            void (async () => {
                              const wordId =
                                tool.wordId ||
                                (tool.word ? (await ensureVocabularyItem(tool.word.expression, tool.word.reading, { meaning: tool.word.meaning })).id : '');
                              if (!wordId) return;
                              recordReaderTool(
                                row.sentence.id,
                                tool.visitId,
                                { kind: 'vocabulary', key: readingFeedbackTargetKey(wordId), label: tool.surface },
                                outcome,
                              );
                            })();
                            recordReaderTool(
                              row.sentence.id,
                              tool.visitId,
                              { kind: 'expression', key: readingCheckTargetKey(row.sentence.id), label: tool.tile.text },
                              outcome,
                            );
                          }}
                          onClose={() => setReaderTool(undefined)}
                        />
                      );
                    }
                    if (readerTool.kind === 'tiles') {
                      const tool = readerTool;
                      return (
                        <div className="stack" style={{ gap: '0.35rem' }} role="group" aria-label="Ear tiles">
                          <p className="muted" style={{ margin: 0 }}>
                            Listen, then tap the tiles you hear in order. Some were never said.
                          </p>
                          <div className="row" style={{ gap: '0.4rem' }}>
                            {audio ? (
                              <button type="button" onClick={() => toggleSentencePlay(index)}>
                                {isSequencePlaying && singleIndexRef.current === index ? 'Stop' : 'Play'}
                              </button>
                            ) : null}
                            <button type="button" onClick={() => setReaderTool(undefined)}>Close</button>
                          </div>
                          <EarTilesBank
                            puzzle={tool.puzzle}
                            progress={tool.progress}
                            onTap={(tileId) => tapReaderTile(tool, tileId)}
                            finish={<button type="button" onClick={() => setReaderTool(undefined)}>Done</button>}
                          />
                        </div>
                      );
                    }
                    if (readerTool.kind === 'shadow') {
                      const tool = readerTool;
                      return (
                        <div className="stack" style={{ gap: '0.35rem' }} role="group" aria-label="Shadowing tool">
                          <Suspense fallback={<p className="muted">Loading shadowing…</p>}>
                            <ShadowWorkspace
                              key={tool.visitId}
                              bookId={bookId}
                              sentenceId={row.sentence.id}
                              embedded
                              visitId={tool.visitId}
                              focusSurface={tool.focusSurface}
                              fromSessionStep={tool.fromSessionStep}
                              onSnoozed={() => setReaderTool(undefined)}
                            />
                          </Suspense>
                          <ShadowSelfRating
                            onRecord={(outcome) =>
                              recordReaderTool(
                                row.sentence.id,
                                tool.visitId,
                                { kind: 'expression', key: shadowTargetKey(row.sentence.id), label: 'Shadowing' },
                                outcome,
                              )
                            }
                          />
                          <div><button type="button" onClick={() => setReaderTool(undefined)}>Close shadowing</button></div>
                        </div>
                      );
                    }
                    if (readerTool.kind === 'recall') {
                      const tool = readerTool;
                      return (
                        <ReadCheckPanel
                          key={tool.visitId}
                          revealed={tool.revealed}
                          hasAudio={Boolean(audio)}
                          playing={isSequencePlaying && singleIndexRef.current === index}
                          onPlay={() => toggleSentencePlay(index)}
                          onReveal={() => setReaderTool({ ...tool, revealed: true })}
                          onRecord={(outcome) => recordReadCheck(row.sentence.id, tool.visitId, outcome)}
                          causes={[
                            'reading',
                            'meaning',
                            ...(audio ? (['listening'] as const) : []),
                            // Only a sentence with a pattern the Grammar check can name; otherwise the cause would lead nowhere.
                            ...((data.patternsBySentence.get(row.sentence.id)?.length ?? 0) > 0 ? (['grammar'] as const) : []),
                          ]}
                          onCause={(cause) => {
                            void offerFollowUp(row.sentence, Boolean(audio), tool.visitId, cause).then((offer) => {
                              if (offer) setReaderTool((current) => (current?.visitId === tool.visitId ? { ...tool, offer } : current));
                            });
                          }}
                          offer={tool.offer?.tool}
                          onTakeOffer={tool.offer ? () => toggleReaderTool(row.sentence, tool.offer!.tool, undefined, tool.visitId) : undefined}
                          onClose={() => setReaderTool(undefined)}
                          onResetWalked={
                            summariseSentenceProgress(lessonEvents ?? [], row.sentence.id).walkedThrough
                              ? () => void resetSentenceWalkthrough({ sentenceId: row.sentence.id, bookId, chapterId, visitId: tool.visitId })
                              : undefined
                          }
                        />
                      );
                    }
                    if (readerTool.kind === 'grammar') {
                      const tool = readerTool;
                      return (
                        <GrammarCheckPanel
                          key={tool.visitId}
                          sentence={row.sentence}
                          patterns={data.patternsBySentence.get(row.sentence.id) ?? []}
                          onRecord={(outcome, pattern) => {
                            recordPatternFeedback(row.sentence.id, tool.visitId, pattern, 'use', outcome);
                          }}
                          onClose={() => setReaderTool(undefined)}
                        />
                      );
                    }
                    const tool = readerTool;
                    return (
                      <WordMeaningPanel
                        key={tool.visitId}
                        sentence={row.sentence}
                        expression={tool.expression}
                        onRecord={(outcome, word) => {
                          // Evidence is keyed by vocabulary item; make just that item (no link, no card) when the word has none yet.
                          void (async () => {
                            const vocabularyItemId =
                              word.vocabularyItemId || (await ensureVocabularyItem(word.expression, word.reading, { meaning: word.meaning })).id;
                            recordReaderTool(
                              row.sentence.id,
                              tool.visitId,
                              { kind: 'vocabulary', key: meaningCheckTargetKey(vocabularyItemId), label: word.expression },
                              outcome,
                            );
                          })();
                        }}
                        onClose={() => setReaderTool(undefined)}
                      />
                    );
                  })()}
                  {toolNotice?.sentenceId === row.sentence.id ? (
                    <p className="muted" role="status" style={{ margin: 0 }}>
                      {toolNotice.text}{' '}
                      {toolNotice.missingAudio ? (
                        <ReloadSentenceAudioButton sentenceId={row.sentence.id} label="Fetch audio" />
                      ) : null}
                    </p>
                  ) : null}
                  {(() => {
                    const here = walkthroughFocus.filter((target) => target.sentenceIds.includes(row.sentence.id));
                    return here.length > 0 ? (
                      <span className="muted" style={{ fontSize: '0.85em' }}>
                        Focus here: <span className="jp">{here.map((target) => target.label).join('、')}</span>
                      </span>
                    ) : null;
                  })()}
                  {(() => {
                    // A word check asks for a meaning the word help and translation would otherwise print right under it; Ear Tiles' word help would list the tiles.
                    // The Write check's own hint ladder decides which words show.
                    if (writeCheckId === row.sentence.id) return null;
                    if (((!answeredVisits.has(readerTool?.visitId ?? '') && (readerTool?.kind === 'meaning' || readerTool?.kind === 'grammar')) || readerTool?.kind === 'tiles' || (readerTool?.kind === 'recall' && !readerTool.revealed)) && readerTool.sentenceId === row.sentence.id) return null;
                    const help = sentenceWordHelp(row.sentence.vocabularySuggestions, data.knownExpressions, data.savedMeanings);
                    const override = wordHelpOverride.get(row.sentence.id);
                    const shown = override === 'all' ? help.allWords : override === 'none' ? [] : help.newWords;
                    const setOverride = (value: 'all' | 'none' | undefined) =>
                      setWordHelpOverride((prev) => {
                        const next = new Map(prev);
                        if (value) next.set(row.sentence.id, value);
                        else next.delete(row.sentence.id);
                        return next;
                      });
                    if (help.allWords.length === 0) return null;
                    return (
                      <div className="stack" style={{ gap: '0.15rem' }}>
                        {shown.length > 0 ? <WordGlossList words={shown} /> : null}
                        <span className="muted" style={{ fontSize: '0.8em' }}>
                          {override === 'all'
                            ? 'Showing every word. '
                            : override === 'none'
                              ? 'Word help hidden. '
                              : help.newWords.length > 0
                                ? `${help.unknownCount} of ${help.total} words you don't know well yet. `
                                : 'You know these words well. '}
                          {override !== 'all' && help.allWords.length > shown.length ? (
                            <button type="button" onClick={() => setOverride('all')}>Show all words</button>
                          ) : null}{' '}
                          {shown.length > 0 && override !== 'none' ? (
                            <button type="button" onClick={() => setOverride('none')}>Hide</button>
                          ) : null}
                          {override ? (
                            <button type="button" onClick={() => setOverride(undefined)}>Reset</button>
                          ) : null}
                          {shown.length > 0 && !otherContexts.has(row.sentence.id) ? (
                            <button type="button" onClick={() => showOtherContexts(row.sentence.id, shown.map((word) => word.expression))}>
                              More sentences with these words
                            </button>
                          ) : null}
                        </span>
                        {(() => {
                          const found = otherContexts.get(row.sentence.id);
                          if (!found) return null;
                          if (found === 'loading') return <span className="muted" style={{ fontSize: '0.8em' }}>Looking…</span>;
                          const withContexts = shown.filter((word) => (found.get(word.expression) ?? []).length > 0);
                          if (withContexts.length === 0) {
                            return <span className="muted" style={{ fontSize: '0.8em' }}>No other studied sentences use these words yet.</span>;
                          }
                          return (
                            <ul className="muted" aria-label="Other sentences with these words" style={{ margin: 0, paddingLeft: '1.1rem', fontSize: '0.85em' }}>
                              {withContexts.map((word) => (
                                <li key={word.expression}>
                                  <span className="jp">{word.expression}</span>
                                  <ul style={{ margin: 0, paddingLeft: '1rem' }}>
                                    {found.get(word.expression)!.map((context) => (
                                      <li key={context.sentenceId}>
                                        <span className="jp">{context.japanese}</span>
                                        {context.translation ? <div>{context.translation}</div> : null}
                                      </li>
                                    ))}
                                  </ul>
                                </li>
                              ))}
                            </ul>
                          );
                        })()}
                      </div>
                    );
                  })()}
                  <div className="row" style={{ gap: '0.5rem' }}>
                    {(() => {
                      if (writeCheckId === row.sentence.id) return null; // the card already shows the English prompt
                      const help = sentenceWordHelp(row.sentence.vocabularySuggestions, data.knownExpressions, data.savedMeanings);
                      // Mostly-unknown sentences show their translation by default; the toggle flips the default either way.
                      const mostlyUnknown = help.total > 0 && help.unknownCount * 2 > help.total;
                      const answered = readerTool !== undefined && answeredVisits.has(readerTool.visitId);
                      const wordChecking = ((!answered && (readerTool?.kind === 'meaning' || readerTool?.kind === 'grammar')) || (readerTool?.kind === 'recall' && !readerTool.revealed)) && readerTool.sentenceId === row.sentence.id;
                      // An answered word, grammar, dictation or reading check shows the meaning too.
                      const checkAnswered = answered && (readerTool.kind === 'meaning' || readerTool.kind === 'grammar' || readerTool.kind === 'dictate' || readerTool.kind === 'reading') && readerTool.sentenceId === row.sentence.id;
                      // A revealed Read check always shows the meaning, even for sentences made only of known words.
                      const readCheckRevealed = readerTool?.kind === 'recall' && readerTool.revealed && readerTool.sentenceId === row.sentence.id;
                      const shown = readCheckRevealed || checkAnswered || (!wordChecking && mostlyUnknown !== revealedTranslations.has(row.sentence.id));
                      return shown ? (
                        <>
                          <div className="muted">{row.sentence.translation || '(no translation)'}</div>
                          {chapterMode ? null : <button type="button" onClick={() => toggleTranslation(row.sentence.id)}>Hide translation</button>}
                        </>
                      ) : chapterMode ? null : (
                        <button type="button" onClick={() => toggleTranslation(row.sentence.id)}>Show translation</button>
                      );
                    })()}
                    {chapterMode ? null : (<>
                    <button
                      type="button"
                      aria-expanded={walkthroughId === row.sentence.id}
                      onClick={() => setWalkthroughId(walkthroughId === row.sentence.id ? undefined : row.sentence.id)}
                    >
                      Walk through
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleStructure(row.sentence.id)}
                    >
                      {revealedStructures.has(row.sentence.id) ? 'Hide structure' : 'Show structure'}
                    </button>
                    <button type="button" aria-pressed={readerTool?.sentenceId === row.sentence.id && readerTool.kind === 'dictate'}
                      onClick={() => toggleReaderTool(row.sentence, 'dictate')}>Dictation</button>
                    <button type="button" aria-pressed={readerTool?.sentenceId === row.sentence.id && readerTool.kind === 'tiles'}
                      onClick={() => toggleReaderTool(row.sentence, 'tiles')}>Ear tiles</button>
                    <button type="button" aria-pressed={readerTool?.sentenceId === row.sentence.id && readerTool.kind === 'shadow'}
                      onClick={() => toggleReaderTool(row.sentence, 'shadow')}>Shadowing</button>
                    <button type="button" aria-pressed={readerTool?.sentenceId === row.sentence.id && readerTool.kind === 'recall'}
                      onClick={() => toggleReaderTool(row.sentence, 'recall')}>Read check</button>
                    <button type="button" aria-pressed={readerTool?.sentenceId === row.sentence.id && readerTool.kind === 'meaning'}
                      onClick={() => toggleReaderTool(row.sentence, 'meaning')}>Word check</button>
                    </>)}
                  </div>
                  {(() => {
                    const progress = describeSentenceProgress(summariseSentenceProgress(lessonEvents ?? [], row.sentence.id));
                    if (!progress) return null;
                    const journey = buildSentenceJourney({
                      sentenceId: row.sentence.id,
                      events: lessonEvents ?? [],
                      vocabulary: row.sentence.vocabularySuggestions
                        .filter((item) => item.selectedByDefault)
                        .map((item) => ({ expression: item.expression, surface: item.surface })),
                      knownExpressions: data.knownExpressions,
                      structure: walkthroughFocus
                        .filter((target) => target.sentenceIds.includes(row.sentence.id) && (target.kind === 'grammar' || target.preparedKind === 'expression'))
                        .map((target) => ({ key: target.id, label: target.label })),
                    });
                    return (
                      <>
                        <div className="muted" aria-label="Sentence progress">Your progress here: {progress}</div>
                        <SentenceJourneyDetails journey={journey} />
                      </>
                    );
                  })()}
                  {walkthroughId === row.sentence.id ? (
                    <SentenceWalkthrough
                      sentence={row.sentence}
                      savedChunks={data.chunksBySentence.get(row.sentence.id)}
                      structureDraft={data.structureDrafts[row.sentence.id]}
                      audio={audio}
                      focusTargets={walkthroughFocus}
                      episodeSentences={episodeSentences}
                      compareAids={compareAids}
                      onWordTap={(expression) => {
                        const word = (data.wordsBySentence.get(row.sentence.id) ?? []).find((item) => item.expression === expression);
                        if (word && !wordTapsBlocked(row.sentence.id)) toggleWordFeedback(row.sentence, word);
                      }}
                      tappablePatterns={(data.patternsBySentence.get(row.sentence.id) ?? []).map((item) => ({ id: item.patternId, start: item.start, end: item.end }))}
                      onPatternTap={(id) => {
                        const pattern = (data.patternsBySentence.get(row.sentence.id) ?? []).find((item) => item.patternId === id);
                        if (pattern && !wordTapsBlocked(row.sentence.id)) togglePatternFeedback(row.sentence, pattern);
                      }}
                      canTapWord={(expression) => (data.wordsBySentence.get(row.sentence.id) ?? []).some((item) => item.expression === expression)}
                      constructionDrafts={data.constructionDrafts}
                      contextWalkthrough={data.contextWalkthroughs[row.sentence.id]}
                      productionPrep={walkthroughProductionPrep}
                      practiceCandidates={piecePracticeCandidates}
                      startProducing={isWriteRoute}
                      onProducingChange={(producing) => setWriteCheckId((current) => (producing ? row.sentence.id : current === row.sentence.id ? undefined : current))}
                      productionGrammar={(data.patternsBySentence.get(row.sentence.id) ?? []).map((item) => ({ name: item.name, template: item.structuralTemplate || undefined }))}
                      importTarget={row.membership.chapterId ? { bookId, chapterId: row.membership.chapterId } : undefined}
                      events={lessonEvents ?? []}
                      englishUnderChunks={searchParams.get('skipCheck') === '1'}
                      onEvent={(event) =>
                        void logSentenceLearningEvent({
                          ...event,
                          bookId,
                          chapterId,
                          inventoryRevision: preparation?.sentenceFingerprint,
                        })
                      }
                      shadowHref={`#/books/${bookId}/shadow/${row.sentence.id}`}
                      quietMode={settings?.quietMode ?? false}
                      onQuietModeChange={(quiet) => void updateSettings({ quietMode: quiet })}
                      onClose={() => setWalkthroughId(undefined)}
                    />
                  ) : null}
                  {walkthroughId === row.sentence.id ? wordFeedbackPanel(row.sentence) : null}
                  {walkthroughId === row.sentence.id ? patternFeedbackPanel(row.sentence) : null}
                  {revealedStructures.has(row.sentence.id)
                    ? (() => {
                        const { chunks: shown, source } = walkthroughChunks(
                          row.sentence,
                          data.chunksBySentence.get(row.sentence.id),
                          data.structureDrafts[row.sentence.id],
                        );
                        const wordGlosses = glossesFromWords(shown, compareAids?.get(row.sentence.id)?.words ?? []);
                        return (
                          <div className="stack" style={{ gap: '0.25rem' }}>
                            <ChunkPuzzleStrip
                              chunks={shown.map((chunk) => ({
                                id: chunk.id,
                                japanese: chunk.japanese,
                                role: chunk.role,
                                gloss: chunk.literalEnglish || wordGlosses.get(chunk.id),
                              }))}
                              showGloss
                            />
                            <span className="muted" style={{ fontSize: '0.8em' }}>
                              {source === 'saved'
                                ? 'From your saved analysis.'
                                : source === 'ai_draft'
                                  ? 'From the AI chunking you imported.'
                                  : 'Rough automatic guess, not a saved analysis — a quick peek at structure, not a substitute for working through it on Analyze.'}
                            </span>
                          </div>
                        );
                      })()
                    : null}
                  {walkthroughId === row.sentence.id ? (
                    deleteState?.sentenceId === row.sentence.id ? (
                      <div className="row" role="group" aria-label="Delete sentence">
                        <span className="muted">Delete this sentence everywhere?</span>
                        <button
                          type="button"
                          className="danger"
                          disabled={deleteState.phase === 'deleting'}
                          onClick={async () => {
                            const id = row.sentence.id;
                            setDeleteState({ sentenceId: id, phase: 'deleting' });
                            try {
                              await deleteSentenceCascade(id);
                              setDeleteState(undefined);
                              setWalkthroughId(undefined);
                              // Leave the now-missing lesson URL; the live query drops the row.
                              if (lessonSentenceId) navigate(`/books/${bookId}/read${chapterId ? `?chapter=${encodeURIComponent(chapterId)}` : ''}`, { replace: true });
                            } catch (error) {
                              setDeleteState(undefined);
                              window.alert(error instanceof Error ? error.message : String(error));
                            }
                          }}
                        >
                          {deleteState.phase === 'deleting' ? 'Deleting…' : 'Confirm delete'}
                        </button>
                        <button type="button" disabled={deleteState.phase === 'deleting'} onClick={() => setDeleteState(undefined)}>Cancel</button>
                      </div>
                    ) : (
                      <div className="row">
                        <button type="button" className="danger" onClick={() => setDeleteState({ sentenceId: row.sentence.id, phase: 'confirm' })}>
                          Delete sentence
                        </button>
                      </div>
                    )
                  ) : null}
                </div>
              </div>
            </div>
          );
        })}
      </div>
      {chapterMode && focusedRow ? (() => {
        const translationOpen = translationDefaultShown(focusedRow.sentence) !== revealedTranslations.has(focusedRow.sentence.id);
        const wordOverride = wordHelpOverride.get(focusedRow.sentence.id);
        const nextMode = TEXT_MODE_ORDER[(TEXT_MODE_ORDER.indexOf(displayMode) + 1) % TEXT_MODE_ORDER.length]!;
        return (
          <div className="gloss-rail" role="toolbar" aria-label="Sentence tools" aria-orientation="vertical">
            <button type="button" className="icon-button" aria-label="Previous sentence" title="Previous sentence" disabled={focusedIndex <= 0}
              onClick={() => selectLine(rows[focusedIndex - 1]!.sentence.id)}>↑</button>
            <button type="button" className="icon-button" aria-label="Next sentence" title="Next sentence" disabled={focusedIndex >= rows.length - 1}
              onClick={() => selectLine(rows[focusedIndex + 1]!.sentence.id)}>↓</button>
            <button type="button" className="icon-button" aria-pressed={isSequencePlaying && singleIndexRef.current === focusedIndex}
              aria-label={isSequencePlaying && singleIndexRef.current === focusedIndex ? 'Stop' : 'Play sentence'}
              title={isSequencePlaying && singleIndexRef.current === focusedIndex ? 'Stop' : 'Play this sentence'}
              disabled={!audioByRow[focusedIndex]}
              onClick={() => toggleSentencePlay(focusedIndex)}>{isSequencePlaying && singleIndexRef.current === focusedIndex ? '⏸' : '▶'}</button>
            <button type="button" className="icon-button" aria-pressed={loopSentence}
              aria-label={loopSentence ? 'Loop on' : 'Loop off'} title={loopSentence ? 'Loop this sentence: on' : 'Loop this sentence: off'}
              onClick={toggleLoop}>🔁</button>
            <button type="button" className="icon-button" aria-pressed={translationOpen}
              aria-label={translationOpen ? 'Hide translation' : 'Show translation'} title={translationOpen ? 'Hide translation' : 'Show translation'}
              onClick={() => toggleTranslation(focusedRow.sentence.id)}>EN</button>
            {studyToolButtons(focusedRow.sentence)}
            <button type="button" className="icon-button" aria-pressed={revealedStructures.has(focusedRow.sentence.id)}
              aria-label={revealedStructures.has(focusedRow.sentence.id) ? 'Hide structure' : 'Show structure'}
              title={revealedStructures.has(focusedRow.sentence.id) ? 'Hide structure' : 'Show structure'}
              onClick={() => toggleStructure(focusedRow.sentence.id)}>🧱</button>
            <button type="button" className="icon-button" aria-pressed={wordOverride === 'all'}
              aria-label={wordOverride === 'all' ? 'Back to default word help' : 'Show all word help'}
              title={wordOverride === 'all' ? 'Back to default word help' : 'Show all word help'}
              onClick={() => setWordHelpOverride((prev) => {
                const next = new Map(prev);
                if (wordOverride === 'all') next.delete(focusedRow.sentence.id);
                else next.set(focusedRow.sentence.id, 'all');
                return next;
              })}>語</button>
            <button type="button" className="icon-button" aria-label={`Text: ${TEXT_MODE_LABELS[displayMode]}. Switch display`}
              title={`Text: ${TEXT_MODE_LABELS[displayMode]} (tap for ${TEXT_MODE_LABELS[nextMode]})`}
              onClick={() => setDisplayMode(nextMode)}>
              {TEXT_MODE_GLYPHS[displayMode]}
            </button>
            <Link className="icon-button" to={`/books/${bookId}`} aria-label="Back to book" title="Back to book">📖</Link>
          </div>
        );
      })() : null}
      </div>
    </div>
  );
}
