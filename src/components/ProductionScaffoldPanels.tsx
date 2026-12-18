import { useEffect, useMemo, useState } from 'react';

import { gradeDictation } from '../lib/dictationAnswer';
import type { PieceMark } from '../lib/productionAttempt';
import type { DrillPiece } from '../lib/piecePractice';
import { markPromptTerms, type GapSegment, type Piece } from '../lib/productionScaffold';

type GapStatus = 'open' | 'right' | 'wrong' | 'shown';

/** Rungs 3 and 4: the sentence with some key words blanked; each blank is cued by its meaning and checked locally (feedback only). */
export function GapFill({
  segments,
  onAssembled,
  onShown,
  onCheck,
}: {
  segments: GapSegment[];
  onAssembled: (text: string) => void;
  onShown: (count: number) => void;
  onCheck: () => void;
}) {
  const expected = useMemo(() => segments.filter((segment) => segment.gap).map((segment) => segment.text), [segments]);
  const [typed, setTyped] = useState<string[]>(() => expected.map(() => ''));
  const [status, setStatus] = useState<GapStatus[]>(() => expected.map(() => 'open'));

  useEffect(() => {
    let gapIndex = 0;
    onAssembled(
      segments
        .map((segment) => {
          if (!segment.gap) return segment.text;
          const index = gapIndex++;
          return status[index] === 'shown' ? segment.text : (typed[index] ?? '');
        })
        .join(''),
    );
    onShown(status.filter((item) => item === 'shown').length);
  }, [segments, typed, status, onAssembled, onShown]);

  function check() {
    onCheck();
    setStatus((current) =>
      current.map((item, index) => (item === 'shown' ? item : gradeDictation(typed[index] ?? '', expected[index]!).correct ? 'right' : 'wrong')),
    );
  }

  let gapIndex = 0;
  const wrongCount = status.filter((item) => item === 'wrong').length;
  return (
    <div className="stack" style={{ gap: '0.4rem' }}>
      <div className="jp jp-lg" lang="ja" aria-label="Sentence with gaps">
        {segments.map((segment, position) => {
          if (!segment.gap) return <span key={position}>{segment.text}</span>;
          const index = gapIndex++;
          if (status[index] === 'shown') return <mark key={position}>{segment.text}</mark>;
          return (
            <input
              key={position}
              lang="ja"
              aria-label={`Gap ${index + 1}: ${segment.gap.meaning}${segment.gap.particle ? ' (with its particle)' : ''}`}
              placeholder={segment.gap.particle ? `${segment.gap.meaning} + particle` : segment.gap.meaning}
              size={Math.max(6, segment.text.length * 2)}
              value={typed[index] ?? ''}
              aria-invalid={status[index] === 'wrong' || undefined}
              onChange={(event) => {
                setTyped((current) => current.map((value, i) => (i === index ? event.target.value : value)));
                setStatus((current) => current.map((value, i) => (i === index && value !== 'shown' ? 'open' : value)));
              }}
              style={{ margin: '0 0.15rem' }}
            />
          );
        })}
      </div>
      <div className="row" style={{ gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
        <button type="button" className="primary" disabled={typed.every((value, index) => status[index] === 'shown' || !value.trim())} onClick={check}>
          Check the gaps
        </button>
        {wrongCount > 0 ? (
          <button type="button" onClick={() => setStatus((current) => current.map((item) => (item === 'right' ? item : 'shown')))}>
            Show the gap answers
          </button>
        ) : null}
        {status.every((item) => item === 'right' || item === 'shown') && status.includes('right') ? <span role="status">All filled in.</span> : null}
      </div>
      {wrongCount > 0 ? (
        <div className="muted" role="status">
          Not the model&rsquo;s wording for {wrongCount === 1 ? 'one gap' : 'some gaps'}. A different valid answer is fine, so judge for yourself.
        </div>
      ) : null}
    </div>
  );
}

/** Rung 5: a long sentence written one piece at a time, each cued by its meaning, then handed to the normal writing box. */
export function PieceBuild({
  pieces,
  onShown,
  onDone,
}: {
  pieces: Piece[];
  onShown: (count: number) => void;
  onDone: (text: string) => void;
}) {
  const [accepted, setAccepted] = useState<string[]>([]);
  const [typed, setTyped] = useState('');
  const [missed, setMissed] = useState(false);
  const [shown, setShown] = useState(0);
  const piece = pieces[accepted.length]!;

  useEffect(() => onShown(shown), [shown, onShown]);

  function accept(text: string, wasShown: boolean) {
    const next = [...accepted, text];
    setTyped('');
    setMissed(false);
    if (wasShown) setShown((n) => n + 1);
    if (next.length === pieces.length) onDone(next.join(''));
    else setAccepted(next);
  }

  return (
    <div className="stack" style={{ gap: '0.4rem' }}>
      <div className="muted">Piece {accepted.length + 1} of {pieces.length}</div>
      {accepted.length > 0 ? <div className="jp jp-lg" lang="ja" aria-label="So far">{accepted.join('')}</div> : null}
      <div>Next: <strong>{piece.cue}</strong></div>
      <input
        lang="ja"
        aria-label="This piece in Japanese"
        value={typed}
        onChange={(event) => {
          setTyped(event.target.value);
          setMissed(false);
        }}
      />
      <div className="row" style={{ gap: '0.5rem', flexWrap: 'wrap' }}>
        <button
          type="button"
          className="primary"
          disabled={!typed.trim()}
          onClick={() => (gradeDictation(typed, piece.text).correct ? accept(piece.text, false) : setMissed(true))}
        >
          Check this piece
        </button>
        {missed ? <button type="button" onClick={() => accept(typed.trim(), false)}>Keep mine</button> : null}
        <button type="button" onClick={() => accept(piece.text, true)}>Show this piece</button>
      </div>
      {missed ? <div className="muted" role="status">Not the model&rsquo;s wording. Try again, keep yours if you think it works, or show the piece.</div> : null}
    </div>
  );
}


/**
 * Stage 1 of the Write check: the sentence's pieces one at a time, each cued by its meaning. The local compare is feedback
 * only; "Got it" / "Not yet" is the learner's own mark. A piece is known after two Got it marks in a row (across sessions).
 */
export function PieceDrill({
  pieces,
  prompt,
  japanese,
  onFinish,
}: {
  pieces: DrillPiece[];
  /** The English prompt of the check sentence: the piece's words are marked in it. */
  prompt?: string;
  /** The check sentence: shown with the piece blanked so the piece's place in it is clear. */
  japanese?: string;
  onFinish: (marks: PieceMark[]) => void;
}) {
  const [index, setIndex] = useState(0);
  const [marks, setMarks] = useState<PieceMark[]>([]);
  const [typed, setTyped] = useState('');
  const [result, setResult] = useState<'right' | 'wrong' | 'shown' | null>(null);
  const drillPiece = pieces[index]!;
  const piece = drillPiece.practice ?? drillPiece;
  // The check sentence's own piece is marked in its English prompt; a practice piece lives in another sentence, so only its Japanese is shown.
  const markedPrompt = useMemo(() => {
    if (!prompt || drillPiece.practice || !drillPiece.terms?.length) return undefined;
    const parts = markPromptTerms(prompt, drillPiece.terms);
    return parts.some((part) => part.gap !== undefined) ? parts : undefined;
  }, [prompt, drillPiece]);
  const blankedJapanese = useMemo(() => {
    const sentence = drillPiece.practice ? drillPiece.practice.japanese : japanese;
    const at = sentence ? sentence.indexOf(piece.text) : -1;
    return sentence && at >= 0 ? { before: sentence.slice(0, at), after: sentence.slice(at + piece.text.length) } : undefined;
  }, [drillPiece, japanese, piece.text]);

  function mark(known: boolean) {
    const next = [...marks, { text: drillPiece.text, known, ...(drillPiece.practice ? { viaSentenceId: drillPiece.practice.sentenceId } : {}) }];
    setTyped('');
    setResult(null);
    if (index + 1 >= pieces.length) onFinish(next);
    else {
      setMarks(next);
      setIndex(index + 1);
    }
  }

  return (
    <div className="stack" style={{ gap: '0.4rem' }}>
      <div className="muted">Piece {index + 1} of {pieces.length}: say each part before the whole sentence</div>
      {drillPiece.practice ? <div className="muted">Same word, in a different sentence from your books</div> : null}
      {markedPrompt ? (
        <div lang="en" aria-label="English sentence with the piece marked">
          {markedPrompt.map((part, position) => (part.gap !== undefined ? <mark key={position}>{part.text}</mark> : <span key={position}>{part.text}</span>))}
        </div>
      ) : null}
      {blankedJapanese ? (
        <div className="jp jp-lg" lang="ja" aria-label="Sentence with the piece blanked">
          {blankedJapanese.before}
          <mark>{result === 'shown' || result === 'wrong' ? piece.text : '＿＿＿'}</mark>
          {blankedJapanese.after}
        </div>
      ) : null}
      <div>Write in Japanese: <strong>{piece.cue}</strong></div>
      <input
        lang="ja"
        aria-label="This piece in Japanese"
        value={typed}
        onChange={(event) => {
          setTyped(event.target.value);
          setResult(null);
        }}
      />
      <div className="row" style={{ gap: '0.5rem', flexWrap: 'wrap' }}>
        <button
          type="button"
          className="primary"
          disabled={!typed.trim()}
          onClick={() => setResult(gradeDictation(typed, piece.text).correct ? 'right' : 'wrong')}
        >
          Check this piece
        </button>
        <button type="button" onClick={() => setResult('shown')}>Show this piece</button>
      </div>
      {result === 'right' ? <div role="status">Matches the model.</div> : null}
      {result === 'wrong' ? <div className="muted" role="status">Not the model&rsquo;s wording. A different valid answer is fine, so judge for yourself.</div> : null}
      {result === 'shown' || result === 'wrong' ? <div className="jp jp-lg" lang="ja" aria-label="Model piece">{piece.text}</div> : null}
      {result ? (
        <div className="row" style={{ gap: '0.5rem' }}>
          <button type="button" onClick={() => mark(true)}>Got it</button>
          <button type="button" onClick={() => mark(false)}>Not yet</button>
        </div>
      ) : null}
    </div>
  );
}
