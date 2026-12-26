import { useEffect, useState } from 'react';

import { getGrammarCheckExample, getGrammarExamples, getWordMeaningCheckTarget, pickGrammarCheckPatternId, updateGrammarPattern, type GrammarCheckExample } from '../db/repository';
import type { Sentence } from '../domain/types';
import { explainGrammarPattern, type GrammarExplanationResult } from '../lib/grammarAssist';
import { gradeDictation, typedAsKana } from '../lib/dictationAnswer';
import { lookupWordAlternatives, type WordAlternatives } from '../lib/wordAlternatives';
import { FOLLOW_UP_CAUSE_LABEL, FOLLOW_UP_LABEL, FOLLOW_UP_PURPOSE, type FollowUpCause, type FollowUpTool } from '../lib/followUpOffer';
import type { TileDictation } from '../lib/earTiles';
import { GrammarExplanation } from './GrammarExplanation';

/**
 * Study tools that act on the reader's focused sentence in place (docs/ROADMAP.md
 * "reader as the single study surface"). Each reports the learner's own
 * "got it / needed help" call; nothing here grades FSRS or picks a rating.
 */
export type ReaderToolOutcome = 'got_it' | 'needed_help';

/** The blanked sentence line for dictation: the sentence with the target phrase cut out. */
export function DictationBlankLine({ tile }: { tile: TileDictation }) {
  return (
    <div className="jp jp-lg" lang="ja" aria-label="Sentence with a phrase blanked">
      {tile.before}
      <span aria-hidden="true">＿＿＿</span>
      {tile.after}
    </div>
  );
}

export function DictationBlankPanel({
  tile,
  hasAudio,
  playing,
  onPlay,
  onAnotherPhrase,
  onRecord,
  onClose,
}: {
  tile: TileDictation;
  hasAudio: boolean;
  playing: boolean;
  onPlay: () => void;
  onAnotherPhrase: () => void;
  onRecord: (outcome: ReaderToolOutcome) => void;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState('');
  const [checked, setChecked] = useState(false);
  const [recorded, setRecorded] = useState(false);
  const grade = checked ? gradeDictation(typed, tile.text, tile.reading || undefined) : null;
  const asKana = typedAsKana(typed);

  return (
    <div className="stack" style={{ gap: '0.35rem' }} role="group" aria-label="Dictation">
      <p className="muted" style={{ margin: 0 }}>
        Listen and type the missing phrase (kanji, kana or romaji).
      </p>
      <div className="row" style={{ gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap' }}>
        {hasAudio ? (
          <button type="button" onClick={onPlay}>{playing ? 'Stop' : 'Play'}</button>
        ) : (
          <span className="muted">No audio for this sentence.</span>
        )}
        <button type="button" onClick={onAnotherPhrase}>Another phrase</button>
        <button type="button" onClick={onClose}>Close</button>
      </div>
      {!checked ? (
        <form
          className="row"
          onSubmit={(event) => {
            event.preventDefault();
            if (typed.trim()) setChecked(true);
          }}
        >
          <label>
            Missing phrase
            <input type="text" value={typed} autoComplete="off" onChange={(event) => setTyped(event.target.value)} />
          </label>
          <button type="submit">Check</button>
        </form>
      ) : (
        <div className="stack" style={{ gap: '0.25rem' }}>
          <p style={{ margin: 0, fontWeight: 600 }}>{grade?.correct ? '✓ Matches' : '✗ Not quite'}</p>
          <p style={{ margin: 0 }}>
            Answer: <span className="jp">{tile.text}</span>
            {tile.reading && tile.reading !== tile.text ? <span className="muted"> ({tile.reading})</span> : null}
          </p>
          {!grade?.correct ? (
            <p className="muted" style={{ margin: 0 }}>
              You typed: <span className="jp">{typed.trim()}</span>
              {asKana ? <> → <span className="jp">{asKana}</span></> : null}
            </p>
          ) : null}
          {!recorded ? (
            <div className="row" style={{ gap: '0.4rem', alignItems: 'center' }}>
              <span className="muted">How was that?</span>
              <button type="button" onClick={() => { onRecord('got_it'); setRecorded(true); }}>Got it</button>
              <button type="button" onClick={() => { onRecord('needed_help'); setRecorded(true); }}>Needed help</button>
            </div>
          ) : (
            <p className="muted" style={{ margin: 0 }}>Recorded. Close this or try another phrase.</p>
          )}
        </div>
      )}
    </div>
  );
}

/** The sentence with the phrase being read-checked marked, no furigana and no help. */
export function ReadingCheckLine({ tile }: { tile: TileDictation }) {
  return (
    <div className="jp jp-lg" lang="ja">
      {tile.before}
      <span className="pa-marked" data-testid="reading-check-phrase">{tile.text}</span>
      {tile.after}
    </div>
  );
}

/**
 * Reading check: the learner couldn't read a word in the reader. The phrase holding it is marked in the plain
 * sentence; they type its reading (kana or romaji, graded against the reading only, so typing the kanji doesn't
 * count), see the answer, optionally hear the clip, and judge it themselves. The typed match is feedback only.
 */
export function ReadingCheckPanel({
  tile,
  surface,
  picked = false,
  hasAudio,
  playing,
  onPlay,
  onRecord,
  onClose,
}: {
  tile: TileDictation;
  /** The word they missed, named so the marked phrase is not mistaken for the whole task. */
  surface: string;
  /** The word was picked as the sentence's weakest reading, not one the learner marked as missed. */
  picked?: boolean;
  hasAudio: boolean;
  playing: boolean;
  onPlay: () => void;
  onRecord: (outcome: ReaderToolOutcome) => void;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState('');
  const [shown, setShown] = useState(false);
  const [recorded, setRecorded] = useState(false);
  const grade = shown && typed.trim() ? gradeDictation(typed, tile.reading) : null;
  const asKana = typedAsKana(typed);

  return (
    <div className="stack" style={{ gap: '0.35rem' }} role="group" aria-label="Reading check">
      <p className="muted" style={{ margin: 0 }}>
        {picked ? <>Your weakest-read word here: <span className="jp">{surface}</span>.</> : <>You couldn't read <span className="jp">{surface}</span>.</>}{' '}
        Type how the marked phrase is read (kana or romaji).
      </p>
      {!shown ? (
        <form
          className="row"
          style={{ gap: '0.4rem', flexWrap: 'wrap', alignItems: 'flex-end' }}
          onSubmit={(event) => {
            event.preventDefault();
            setShown(true);
          }}
        >
          <label>
            Reading
            <input type="text" value={typed} autoComplete="off" onChange={(event) => setTyped(event.target.value)} />
          </label>
          <button type="submit">{typed.trim() ? 'Check' : "Can't read it"}</button>
          <button type="button" onClick={onClose}>Close</button>
        </form>
      ) : (
        <div className="stack" style={{ gap: '0.25rem' }}>
          {grade ? <p style={{ margin: 0, fontWeight: 600 }}>{grade.correct ? '✓ Matches' : '✗ Not quite'}</p> : null}
          <p style={{ margin: 0 }}>
            Reading: <span className="jp">{tile.reading}</span>
          </p>
          {grade && !grade.correct ? (
            <p className="muted" style={{ margin: 0 }}>
              You typed: <span className="jp">{typed.trim()}</span>
              {asKana ? <> → <span className="jp">{asKana}</span></> : null}
            </p>
          ) : null}
          {hasAudio ? (
            <div><button type="button" onClick={onPlay}>{playing ? 'Stop' : 'Hear it'}</button></div>
          ) : null}
          {!recorded ? (
            <div className="row" style={{ gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap' }}>
              <span className="muted">Could you read it?</span>
              <button type="button" onClick={() => { onRecord('got_it'); setRecorded(true); }}>Got it</button>
              <button type="button" onClick={() => { onRecord('needed_help'); setRecorded(true); }}>Needed help</button>
            </div>
          ) : (
            <div className="row" style={{ gap: '0.4rem', alignItems: 'center' }}>
              <span className="muted">Recorded.</span>
              <button type="button" onClick={onClose}>Close</button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Read check: the sentence is shown plain (no furigana, word help or translation), the learner reads
 * it, optionally listens, then reveals the help and judges how it went. Their call is evidence only.
 */
export function ReadCheckPanel({
  revealed,
  hasAudio,
  playing,
  onPlay,
  onReveal,
  onRecord,
  causes = [],
  onCause,
  offer,
  onTakeOffer,
  onClose,
  onResetWalked,
}: {
  revealed: boolean;
  hasAudio: boolean;
  playing: boolean;
  onPlay: () => void;
  onReveal: () => void;
  onRecord: (outcome: ReaderToolOutcome) => void;
  /**
   * After "Needed help", the learner may say what was hard (one of `causes`) or that they are not sure
   * (`undefined`); the caller then picks the follow-up. Without `onCause` the panel goes straight to the offer.
   */
  causes?: readonly FollowUpCause[];
  onCause?: (cause: FollowUpCause | undefined) => void;
  /** The follow-up suggested once "Needed help" is recorded; taking it opens that tool on this sentence. */
  offer?: FollowUpTool;
  onTakeOffer?: () => void;
  onClose: () => void;
  /** Present when the sentence counts as walked through: lets the learner say it was not really walked. */
  onResetWalked?: () => void;
}) {
  const [recorded, setRecorded] = useState<ReaderToolOutcome | undefined>();
  const [causeAnswered, setCauseAnswered] = useState(false);
  return (
    <div className="stack" style={{ gap: '0.35rem' }} role="group" aria-label="Read check">
      {!revealed ? (
        <>
          <p style={{ margin: 0 }}>Read it without help: what does this sentence say?</p>
          <div className="row" style={{ gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap' }}>
            <button type="button" className="primary" onClick={onReveal}>Show help and meaning</button>
            {hasAudio ? <button type="button" onClick={onPlay}>{playing ? 'Stop' : 'Listen'}</button> : null}
            <button type="button" onClick={onClose}>Close</button>
            {onResetWalked ? (
              <button type="button" onClick={() => { onResetWalked(); onClose(); }}
                title="Clear the walked-through status for this sentence; it leaves the Read check pool until you walk it through">
                I haven't walked this
              </button>
            ) : null}
          </div>
        </>
      ) : !recorded ? (
        <div className="row" style={{ gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap' }}>
          <span className="muted">Did you understand it before the reveal?</span>
          <button type="button" onClick={() => { onRecord('got_it'); setRecorded('got_it'); }}>Got it</button>
          <button type="button" onClick={() => { onRecord('needed_help'); setRecorded('needed_help'); }}>Needed help</button>
        </div>
      ) : recorded === 'needed_help' && onCause && !causeAnswered ? (
        <div className="row" style={{ gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap' }} role="group" aria-label="What was hard">
          <span className="muted">What was hard?</span>
          {causes.map((cause) => (
            <button key={cause} type="button" onClick={() => { setCauseAnswered(true); onCause(cause); }}>
              {FOLLOW_UP_CAUSE_LABEL[cause]}
            </button>
          ))}
          <button type="button" onClick={() => { setCauseAnswered(true); onCause(undefined); }}>Not sure</button>
        </div>
      ) : (
        <div className="row" style={{ gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap' }}>
          <span className="muted">Recorded.</span>
          {offer && onTakeOffer ? (
            <>
              <span>Try {FOLLOW_UP_LABEL[offer]} on it? <span className="muted">({FOLLOW_UP_PURPOSE[offer]})</span></span>
              <button type="button" className="primary" onClick={onTakeOffer}>Try it</button>
              <button type="button" onClick={onClose}>Not now</button>
            </>
          ) : (
            <button type="button" onClick={onClose}>Close</button>
          )}
        </div>
      )}
    </div>
  );
}

/** A content word of the selected sentence the learner can tap to say whether they knew it. */
export interface ReaderWord {
  vocabularyItemId: string;
  surface: string;
  expression: string;
  reading: string;
  meaning: string;
}

/**
 * The learner taps a word and says, in their own words, whether they knew its reading and meaning.
 * Nothing is graded: each answer is evidence for the word-strength model (recall when the answer was
 * hidden while they read, recognition when it was showing). Looking a word up records nothing.
 */
export function WordFeedbackPanel({
  word,
  readingHidden,
  meaningHidden,
  onRecord,
  onShadowPhrase,
  onClose,
}: {
  word: ReaderWord;
  /** Whether the reading / meaning was hidden (no furigana, no word help) when the learner read the word. */
  readingHidden: boolean;
  meaningHidden: boolean;
  onRecord: (facet: 'reading' | 'meaning', outcome: ReaderToolOutcome) => void;
  /** Offered after "I didn't" on the reading: open phrase shadowing on this word's phrase. Absent when the sentence has no clip or sound is off. */
  onShadowPhrase?: () => void;
  onClose: () => void;
}) {
  const [shown, setShown] = useState(false);
  const [given, setGiven] = useState<{ reading?: ReaderToolOutcome; meaning?: ReaderToolOutcome }>({});
  const record = (facet: 'reading' | 'meaning', outcome: ReaderToolOutcome) => {
    if (given[facet]) return;
    onRecord(facet, outcome);
    setGiven((current) => ({ ...current, [facet]: outcome }));
    setShown(true);
  };
  const row = (facet: 'reading' | 'meaning', label: string, hidden: boolean) => (
    <div className="row" style={{ gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap' }}>
      <span style={{ minWidth: '4.5rem' }}>{label}</span>
      {given[facet] ? (
        <span className="muted">{given[facet] === 'got_it' ? 'You knew it' : 'You didn’t know it'}</span>
      ) : (
        <>
          <button type="button" onClick={() => record(facet, 'got_it')}>I knew it</button>
          <button type="button" onClick={() => record(facet, 'needed_help')}>I didn’t</button>
          <span className="muted" style={{ fontSize: '0.8rem' }}>{hidden ? 'was hidden' : 'was showing'}</span>
        </>
      )}
    </div>
  );
  return (
    <div className="stack" style={{ gap: '0.35rem' }} role="group" aria-label="Word feedback">
      <p style={{ margin: 0 }}>
        How well did you know <strong className="jp">{word.surface}</strong>?
      </p>
      {row('reading', 'Reading', readingHidden)}
      {row('meaning', 'Meaning', meaningHidden)}
      {shown ? (
        <p style={{ margin: 0 }}>
          <span className="jp">{word.expression}</span>
          {word.reading ? <span className="muted"> ({word.reading})</span> : null}
          {word.meaning ? <> — {word.meaning}</> : null}
        </p>
      ) : (
        <div><button type="button" onClick={() => setShown(true)}>Show reading and meaning</button></div>
      )}
      {shown ? <WordAlternativesRow word={word} /> : null}
      {onShadowPhrase && given.reading === 'needed_help' ? (
        <div><button type="button" onClick={onShadowPhrase}>Shadow this phrase</button></div>
      ) : null}
      <div><button type="button" onClick={onClose}>Close</button></div>
    </div>
  );
}

/**
 * Close alternatives for an interjection, adverb or discourse particle, shown only after the meaning is
 * revealed so the learner commits to their own call first. Display only: nothing is recorded or graded.
 */
export function WordAlternativesRow({ word }: { word: Pick<ReaderWord, 'expression' | 'surface'> }) {
  const sets: WordAlternatives[] = lookupWordAlternatives(word);
  if (sets.length === 0) return null;
  return (
    <div className="stack" style={{ gap: '0.25rem' }} role="group" aria-label="Close alternatives">
      {sets.map((set) => (
        <div key={set.groupId} className="stack" style={{ gap: '0.15rem' }}>
          <span className="muted" style={{ fontSize: '0.8rem' }}>
            Close alternatives — {set.label} (AI-drafted)
          </span>
          <ul style={{ margin: 0, paddingLeft: '1.1rem' }}>
            <li>
              <strong className="jp">{set.current.forms[0]}</strong> — {set.current.note}
            </li>
            {set.others.map((other) => (
              <li key={other.forms[0]}>
                <span className="jp">{other.forms[0]}</span> — {other.note}
              </li>
            ))}
          </ul>
          <span className="muted" style={{ fontSize: '0.8rem' }}>{set.contrast}</span>
        </div>
      ))}
    </div>
  );
}

/** A grammar pattern linked to a sentence, with where it sits in the text. */
export interface ReaderPattern {
  patternId: string;
  name: string;
  shortMeaning: string;
  /** What the construction does in this very sentence, when the link records it. */
  occurrenceExplanation?: string;
  /** The pattern's shape, e.g. "[verb negative] + よりは + いい". */
  structuralTemplate?: string;
  /** Why the construction works: its parts and how they combine. */
  explanation?: string;
  /** Part-by-part breakdown, e.g. "わけ = reason, が marks it, ない = does not exist". */
  structuralNotes?: string;
  surface: string;
  start: number;
  end: number;
}

/**
 * The learner taps a grammar pattern in the sentence and says whether they spotted it as a construction and
 * whether they understood what it does here. Evidence only, like the word panel; the pattern's name and meaning
 * stay hidden until they have answered (or asked to see them).
 */
export function PatternFeedbackPanel({
  pattern,
  sentence,
  onRecord,
  onClose,
}: {
  pattern: ReaderPattern;
  /** The sentence being read, so "other sentences" never repeats it. */
  sentence: { id: string; japanese: string };
  onRecord: (facet: 'spot' | 'use', outcome: ReaderToolOutcome) => void;
  onClose: () => void;
}) {
  const [shown, setShown] = useState(false);
  const [given, setGiven] = useState<{ spot?: ReaderToolOutcome; use?: ReaderToolOutcome }>({});
  const [examples, setExamples] = useState<GrammarCheckExample[] | 'loading' | undefined>();
  // The stored explanation, or an AI draft the learner may keep. A draft is never saved without their say-so.
  const [stored, setStored] = useState<{ explanation?: string; structuralNotes?: string }>({});
  const [draft, setDraft] = useState<
    { status: 'loading' } | { status: 'error'; reason: string } | { status: 'ready'; data: GrammarExplanationResult } | undefined
  >();
  const explanation = stored.explanation ?? pattern.explanation;
  const structuralNotes = stored.structuralNotes ?? pattern.structuralNotes;
  const askForDraft = () => {
    setDraft({ status: 'loading' });
    void explainGrammarPattern({ sentence: sentence.japanese, patternName: pattern.name }).then(
      (result) => setDraft(result.ok ? { status: 'ready', data: result.data } : { status: 'error', reason: result.reason }),
      () => setDraft({ status: 'error', reason: 'Grammar AI is unavailable right now.' }),
    );
  };
  const keepDraft = (data: GrammarExplanationResult) => {
    void updateGrammarPattern(pattern.patternId, { explanation: data.explanation, structuralNotes: data.structuralNotes }).then(
      () => {
        setStored({ explanation: data.explanation, structuralNotes: data.structuralNotes });
        setDraft(undefined);
      },
      () => setDraft({ status: 'error', reason: 'Could not save the explanation.' }),
    );
  };
  const loadExamples = () => {
    setExamples('loading');
    void getGrammarExamples(pattern.patternId, sentence).then(setExamples, () => setExamples([]));
  };
  const record = (facet: 'spot' | 'use', outcome: ReaderToolOutcome) => {
    if (given[facet]) return;
    onRecord(facet, outcome);
    setGiven((current) => ({ ...current, [facet]: outcome }));
    setShown(true);
  };
  const row = (facet: 'spot' | 'use', label: string, hint: string) => (
    <div className="row" style={{ gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap' }}>
      <span style={{ minWidth: '6.5rem' }}>{label}</span>
      {given[facet] ? (
        <span className="muted">{given[facet] === 'got_it' ? 'You knew it' : 'You didn’t know it'}</span>
      ) : (
        <>
          <button type="button" onClick={() => record(facet, 'got_it')}>I knew it</button>
          <button type="button" onClick={() => record(facet, 'needed_help')}>I didn’t</button>
          <span className="muted" style={{ fontSize: '0.8rem' }}>{hint}</span>
        </>
      )}
    </div>
  );
  return (
    <div className="stack" style={{ gap: '0.35rem' }} role="group" aria-label="Grammar feedback">
      <p style={{ margin: 0 }}>
        How well did you know the grammar in <strong className="jp">{pattern.surface}</strong>?
      </p>
      {row('spot', 'Spotting it', 'saw it as a pattern')}
      {row('use', 'What it does', 'understood it here')}
      {shown ? (
        <>
          <p style={{ margin: 0 }}>
            <strong className="jp">{pattern.name}</strong>
            {pattern.occurrenceExplanation || pattern.shortMeaning ? <> — {pattern.occurrenceExplanation || pattern.shortMeaning}</> : null}
          </p>
          {pattern.structuralTemplate ? (
            <p className="muted jp" style={{ margin: 0 }}>{pattern.structuralTemplate}</p>
          ) : null}
          {explanation || structuralNotes ? (
            <div className="stack" style={{ gap: '0.1rem' }} role="group" aria-label="Why it works">
              <span className="muted">Why it works</span>
              {structuralNotes ? <span className="jp">{structuralNotes}</span> : null}
              {explanation ? <span>{explanation}</span> : null}
            </div>
          ) : draft?.status === 'ready' ? (
            <div className="stack" style={{ gap: '0.25rem' }} role="group" aria-label="Why it works (AI draft)">
              <span className="muted">Why it works — AI draft, not verified</span>
              {draft.data.structuralNotes ? <span className="jp">{draft.data.structuralNotes}</span> : null}
              <span>{draft.data.explanation}</span>
              <div className="row" style={{ gap: '0.4rem' }}>
                <button type="button" onClick={() => keepDraft(draft.data)}>Save to this pattern</button>
                <button type="button" onClick={() => setDraft(undefined)}>Discard</button>
              </div>
            </div>
          ) : draft?.status === 'loading' ? (
            <p className="muted" style={{ margin: 0 }}>Working out why it works…</p>
          ) : (
            <div className="stack" style={{ gap: '0.1rem' }}>
              <div><button type="button" onClick={askForDraft}>Explain why it works</button></div>
              {draft?.status === 'error' ? <span className="muted">{draft.reason}</span> : null}
            </div>
          )}
          {examples === undefined ? (
            <div><button type="button" onClick={loadExamples}>See it in other sentences</button></div>
          ) : examples === 'loading' ? (
            <p className="muted" style={{ margin: 0 }}>Looking for other sentences…</p>
          ) : examples.length === 0 ? (
            <p className="muted" style={{ margin: 0 }}>No other sentence with this pattern yet.</p>
          ) : (
            <div className="stack" style={{ gap: '0.5rem' }} role="group" aria-label="Other sentences with this pattern">
              {examples.map((example) => (
                <div key={example.sentenceId} className="stack" style={{ gap: '0.1rem' }}>
                  <div className="jp">
                    {example.parts.before}<mark>{example.parts.match}</mark>{example.parts.after}
                  </div>
                  {example.translation ? <div className="muted">{example.translation}</div> : null}
                  {example.occurrenceExplanation ? (
                    <div className="muted" style={{ fontSize: '0.85rem' }}>{example.occurrenceExplanation}</div>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </>
      ) : (
        <div><button type="button" onClick={() => setShown(true)}>Show the pattern</button></div>
      )}
      <div><button type="button" onClick={onClose}>Close</button></div>
    </div>
  );
}

/**
 * A recall check on one grammar pattern in the sentence, the grammar twin of the word meaning check: it names
 * the stretch of text, hides what the pattern is and does until the learner asks, then they judge their own
 * recall. Evidence only (the `use` facet); it grades no card.
 */
export function GrammarCheckPanel({
  sentence,
  patterns,
  onRecord,
  onClose,
}: {
  sentence: { id: string; japanese: string };
  patterns: ReaderPattern[];
  onRecord: (outcome: ReaderToolOutcome, pattern: ReaderPattern) => void;
  onClose: () => void;
}) {
  const [target, setTarget] = useState<ReaderPattern | undefined | 'loading'>('loading');
  const [revealed, setRevealed] = useState(false);
  const [recorded, setRecorded] = useState<ReaderToolOutcome | undefined>();
  const [guess, setGuess] = useState('');
  const [example, setExample] = useState<GrammarCheckExample | undefined | 'loading'>();

  useEffect(() => {
    let cancelled = false;
    // A snapshot per open, like the word check: the pattern must not change while the learner is thinking.
    void pickGrammarCheckPatternId(patterns.map((pattern) => pattern.patternId)).then(
      (id) => { if (!cancelled) setTarget(patterns.find((pattern) => pattern.patternId === id)); },
      () => { if (!cancelled) setTarget(undefined); },
    );
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a snapshot per open; the array identity changes on every render
  }, []);

  if (target === 'loading') return <p className="muted">Picking a pattern…</p>;
  if (!target) {
    return (
      <div className="stack" style={{ gap: '0.25rem' }}>
        <p className="muted" style={{ margin: 0 }}>No grammar pattern to check in this sentence.</p>
        <div><button type="button" onClick={onClose}>Close</button></div>
      </div>
    );
  }
  return (
    <div className="stack" style={{ gap: '0.35rem' }} role="group" aria-label="Grammar check">
      <p style={{ margin: 0 }}>
        <strong className="jp">{target.surface}</strong> is one grammar pattern, not separate words. What does it mean in this sentence?
      </p>
      {!revealed ? (
        <>
          <input
            type="text"
            value={guess}
            onChange={(event) => setGuess(event.target.value)}
            placeholder="What the whole stretch says, in your own words (optional)"
            aria-label="Your answer"
          />
          <div className="row" style={{ gap: '0.4rem' }}>
            <button type="button" onClick={() => setRevealed(true)}>Show the pattern</button>
            <button type="button" onClick={onClose}>Close</button>
          </div>
        </>
      ) : (
        <div className="stack" style={{ gap: '0.25rem' }}>
          {guess.trim() ? <p className="muted" style={{ margin: 0 }}>You wrote: {guess.trim()}</p> : null}
          <p style={{ margin: 0 }}>
            <strong className="jp">{target.name}</strong>
            {target.occurrenceExplanation || target.shortMeaning ? <> — {target.occurrenceExplanation || target.shortMeaning}</> : null}
          </p>
          <GrammarExplanation pattern={{ id: target.patternId, canonicalName: target.name }} />
          {!recorded ? (
            <div className="row" style={{ gap: '0.4rem', alignItems: 'center' }}>
              <span className="muted">Did you have it?</span>
              <button type="button" onClick={() => { onRecord('got_it', target); setRecorded('got_it'); }}>Got it</button>
              <button
                type="button"
                onClick={() => {
                  onRecord('needed_help', target);
                  setRecorded('needed_help');
                  setExample('loading');
                  void getGrammarCheckExample(target.patternId, sentence).then(setExample, () => setExample(undefined));
                }}
              >
                Needed help
              </button>
            </div>
          ) : (
            <>
              {recorded === 'needed_help' && example && example !== 'loading' ? (
                <div className="stack" style={{ gap: '0.1rem' }} role="group" aria-label="Another example">
                  <span className="muted">The same pattern in another of your sentences:</span>
                  <div className="jp">
                    {example.parts.before}<mark>{example.parts.match}</mark>{example.parts.after}
                  </div>
                  {example.translation ? <div className="muted">{example.translation}</div> : null}
                  {example.occurrenceExplanation ? (
                    <div className="muted" style={{ fontSize: '0.85rem' }}>{example.occurrenceExplanation}</div>
                  ) : null}
                </div>
              ) : null}
              <div className="row" style={{ gap: '0.4rem', alignItems: 'center' }}>
                <span className="muted">Recorded.</span>
                <button type="button" onClick={onClose}>Close</button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

type MeaningTarget = Awaited<ReturnType<typeof getWordMeaningCheckTarget>>;

export function WordMeaningPanel({
  sentence,
  expression,
  onRecord,
  onClose,
}: {
  sentence: Pick<Sentence, 'id' | 'japanese' | 'vocabularySuggestions'>;
  /** Ask about this word (dictionary form) instead of the weakest one, when the sentence has it. */
  expression?: string;
  onRecord: (outcome: ReaderToolOutcome, target: NonNullable<MeaningTarget>) => void;
  onClose: () => void;
}) {
  const [target, setTarget] = useState<MeaningTarget | 'loading'>('loading');
  const [revealed, setRevealed] = useState(false);
  const [recorded, setRecorded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    // A snapshot per open: the word must not change while the learner is thinking of its meaning.
    void getWordMeaningCheckTarget(sentence, 0, expression).then(
      (found) => { if (!cancelled) setTarget(found); },
      () => { if (!cancelled) setTarget(undefined); },
    );
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by sentence id; the object identity changes on every render
  }, [sentence.id]);

  if (target === 'loading') return <p className="muted">Picking a word…</p>;
  if (!target) {
    return (
      <div className="stack" style={{ gap: '0.25rem' }}>
        <p className="muted" style={{ margin: 0 }}>No word with a saved meaning to check in this sentence.</p>
        <div><button type="button" onClick={onClose}>Close</button></div>
      </div>
    );
  }
  return (
    <div className="stack" style={{ gap: '0.35rem' }} role="group" aria-label="Word meaning check">
      <p style={{ margin: 0 }}>
        What does <strong className="jp">{target.surface}</strong> mean here?
      </p>
      {!revealed ? (
        <div className="row" style={{ gap: '0.4rem' }}>
          <button type="button" onClick={() => setRevealed(true)}>Show meaning</button>
          <button type="button" onClick={onClose}>Close</button>
        </div>
      ) : (
        <div className="stack" style={{ gap: '0.25rem' }}>
          <p style={{ margin: 0 }}>
            <span className="jp">{target.expression}</span>
            {target.reading ? <span className="muted"> ({target.reading})</span> : null} — {target.meaning}
          </p>
          {!recorded ? (
            <div className="row" style={{ gap: '0.4rem', alignItems: 'center' }}>
              <span className="muted">Did you have it?</span>
              <button type="button" onClick={() => { onRecord('got_it', target); setRecorded(true); }}>Got it</button>
              <button type="button" onClick={() => { onRecord('needed_help', target); setRecorded(true); }}>Needed help</button>
            </div>
          ) : (
            <div className="row" style={{ gap: '0.4rem', alignItems: 'center' }}>
              <span className="muted">Recorded.</span>
              <button type="button" onClick={onClose}>Close</button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The learner's own call on how a shadowing pass at the whole sentence sounded: "Good" or "Not good".
 * Evidence only (a `target_practice` event); it grades no card and replaces no measured analysis.
 */
export function ShadowSelfRating({ onRecord }: { onRecord: (outcome: ReaderToolOutcome) => void }) {
  const [given, setGiven] = useState<ReaderToolOutcome | undefined>();
  return (
    <div className="row" style={{ gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap' }} role="group" aria-label="Rate your pronunciation">
      <span className="muted">How did your pronunciation go?</span>
      <button type="button" aria-pressed={given === 'needed_help'} onClick={() => { onRecord('needed_help'); setGiven('needed_help'); }}>Not good</button>
      <button type="button" aria-pressed={given === 'got_it'} onClick={() => { onRecord('got_it'); setGiven('got_it'); }}>Good</button>
      <span className="muted" role="status" aria-live="polite">
        {given ? `Recorded: ${given === 'got_it' ? 'Good' : 'Not good'} ✓` : ''}
      </span>
    </div>
  );
}
