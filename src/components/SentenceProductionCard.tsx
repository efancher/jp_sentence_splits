import { useMemo, useState } from 'react';

import { createId } from '../lib/ids';
import { runAssist } from '../lib/miningApi';
import type { AssistBackend } from '../lib/assistRun';
import {
  SELF_RATING_LABELS,
  SELF_RATING_OUTCOME,
  EMPTY_LADDER,
  buildAttemptDetail,
  grammarHintLines,
  revealNext,
  visibleHints,
  type GrammarHintPattern,
  type HintLadder,
  type SelfRating,
} from '../lib/productionAttempt';
import { runProductionJudge, type JudgeAsk } from '../lib/productionJudgeRun';
import type { CombinedJudgement, JudgeVerdict } from '../lib/productionJudge';
import { RUNG_LABELS, rungLadder, type Rung } from '../lib/productionPlacement';
import type { ProductionPrep, ProductionVariation } from '../lib/productionPrep';
import type { DrillPiece } from '../lib/piecePractice';
import { availableRungs, clampRung, markPrompt, planGaps, planPieces } from '../lib/productionScaffold';

import { GapFill, PieceBuild, PieceDrill } from './ProductionScaffoldPanels';

import type { LessonEventInput } from './TargetLessonCard';

const ASSIST_BACKEND_KEY = 'quickmine.assistBackend';

export function storedAssistBackend(): AssistBackend {
  try {
    const saved = localStorage.getItem(ASSIST_BACKEND_KEY);
    return saved === 'claude' || saved === 'opencode' || saved === 'codex' ? saved : 'auto';
  } catch {
    return 'auto';
  }
}

const VERDICT_TEXT: Record<JudgeVerdict, string> = {
  fine: 'This works as a way to say it.',
  valid_different_nuance: 'This works, with a slightly different nuance from the model.',
  understandable_but_unnatural: 'Understandable, but it sounds unnatural.',
  wrong: 'This does not say the same thing yet.',
};

type Phase = 'writing' | 'rating' | 'recorded';

type CardProps = {
  sentence: { id: string; japanese: string };
  prep: ProductionPrep;
  grammar: GrammarHintPattern[];
  targetGrammar?: string;
  visitId: string;
  quietMode: boolean;
  startRung?: Rung;
  /** Pieces still weak (fewer than two Got it marks in a row): drilled one by one before any whole-sentence writing. */
  weakPieces?: DrillPiece[];
  judge?: JudgeAsk;
  onEvent: (event: LessonEventInput) => void;
  onClose: () => void;
};

/**
 * The Write card plus its optional variation follow-ups (one dimension changed, own model answer). A variation
 * is the same card on a different prompt with no hints; its attempts are tagged and never move placement.
 */
export function SentenceProductionCard(props: CardProps) {
  const [variant, setVariant] = useState<ProductionVariation | null>(null);
  const variations = props.prep.variations ?? [];
  const [skippedDrill, setSkippedDrill] = useState(false);
  const [drilled, setDrilled] = useState<{ known: number; weak: number } | null>(null);
  const drillPieces = props.weakPieces ?? [];
  if (!variant && drilled) {
    return (
      <section className="panel stack" aria-label="Write it in Japanese" style={{ gap: '0.5rem' }}>
        <strong>Pieces done</strong>
        <div role="status">
          {drilled.known} marked Got it, {drilled.weak} not yet. A piece counts as known after two Got its in a row, and the whole sentence opens once every piece is known.
        </div>
        <div><button type="button" className="primary" onClick={props.onClose}>Done for now</button></div>
      </section>
    );
  }
  if (!variant && drillPieces.length > 0 && !skippedDrill) {
    return (
      <section className="panel stack" aria-label="Write it in Japanese" style={{ gap: '0.5rem' }}>
        <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <strong>Write it in Japanese: the pieces first</strong>
          <button type="button" onClick={props.onClose}>Back to the walkthrough</button>
        </div>
        <div lang="en"><strong>{props.prep.prompt}</strong></div>
        <PieceDrill
          pieces={drillPieces}
          prompt={props.prep.prompt}
          japanese={props.sentence.japanese}
          onFinish={(marks) => {
            const known = marks.filter((m) => m.known).length;
            props.onEvent({
              id: createId('sl_event'),
              visitId: props.visitId,
              action: 'production_attempt',
              sentenceId: props.sentence.id,
              outcome: known === marks.length ? 'got_it' : 'close',
              assessmentSource: 'self',
              quietMode: props.quietMode,
              production: buildAttemptDetail({ prepVersion: props.prep.version, ladder: EMPTY_LADDER, tries: 1, pieceMarks: marks }),
            });
            setDrilled({ known, weak: marks.length - known });
          }}
        />
        <div><button type="button" onClick={() => setSkippedDrill(true)}>Skip the pieces and write the sentence</button></div>
      </section>
    );
  }
  if (variant) {
    const next = variations.find((v) => v.dimension !== variant.dimension);
    return (
      <ProductionCardBody
        key={variant.dimension}
        {...props}
        sentence={{ id: props.sentence.id, japanese: variant.answer }}
        prep={{ ...props.prep, prompt: variant.prompt, hints: [], variations: undefined }}
        grammar={[]}
        targetGrammar={undefined}
        startRung={0}
        variation={variant.dimension}
        followUps={next ? [next] : []}
        onFollowUp={setVariant}
        onClose={() => setVariant(null)}
      />
    );
  }
  return <ProductionCardBody {...props} followUps={variations} onFollowUp={setVariant} />;
}

function ProductionCardBody({
  sentence,
  prep,
  grammar,
  targetGrammar,
  visitId,
  quietMode,
  startRung = 0,
  judge,
  variation,
  followUps,
  onFollowUp,
  onEvent,
  onClose,
}: CardProps & {
  /** Set when this card is a variation follow-up (the dimension that changed). */
  variation?: string;
  followUps: ProductionVariation[];
  onFollowUp: (variation: ProductionVariation) => void;
}) {
  const [answer, setAnswer] = useState('');
  const [phase, setPhase] = useState<Phase>('writing');
  const [tries, setTries] = useState(0);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [judged, setJudged] = useState<{ judgement: CombinedJudgement; backend: string | null } | null>(null);
  const [disagreed, setDisagreed] = useState(false);

  const limits = useMemo(
    () => ({ vocabTotal: prep.hints.length, grammarMax: (grammar.length === 0 ? 0 : grammar.some((p) => p.template) ? 2 : 1) as 0 | 1 | 2 }),
    [prep.hints.length, grammar],
  );
  const offeredRungs = useMemo(() => (variation ? ([0] as Rung[]) : availableRungs(sentence.japanese, prep.hints, prep.prompt)), [variation, sentence.japanese, prep.hints, prep.prompt]);
  const initialRung = variation ? startRung : clampRung(startRung, sentence.japanese, prep.hints, prep.prompt);
  const [rung, setRung] = useState<Rung>(initialRung);
  const [ladder, setLadder] = useState<HintLadder>(() => rungLadder(initialRung, limits));
  // Scaffolded rungs: gaps to fill (3, 4) or the sentence built piece by piece (5), then the usual writing box.
  const gapSegments = useMemo(() => (rung === 3 || rung === 4 ? planGaps(sentence.japanese, prep.hints, rung, prep.prompt) : null), [rung, sentence.japanese, prep.hints, prep.prompt]);
  const promptParts = useMemo(() => (gapSegments ? markPrompt(prep.prompt, gapSegments) : null), [gapSegments, prep.prompt]);
  const markedCount = promptParts ? promptParts.filter((part) => part.gap !== undefined).length : 0;
  const pieces = useMemo(() => (rung === 5 ? planPieces(sentence.japanese, prep.hints) : null), [rung, sentence.japanese, prep.hints]);
  const [gapAnswer, setGapAnswer] = useState('');
  const [scaffoldShown, setScaffoldShown] = useState(0);
  const [built, setBuilt] = useState(false);
  const scaffolded = Boolean(gapSegments) || (Boolean(pieces) && !built);
  const finalAnswer = gapSegments ? gapAnswer : answer;
  const backend = useMemo(() => storedAssistBackend(), []);
  const ctx = prep.context;
  const contextText = [ctx.speaker && ctx.listener ? `${ctx.speaker} → ${ctx.listener}` : ctx.speaker, ctx.register, ctx.setting].filter(Boolean).join(' · ');

  async function check() {
    const text = answer.trim();
    if (!text) return;
    setBusy(true);
    setProblem(null);
    setTries((n) => n + 1);
    let usedBackend: string | null = null;
    const ask: JudgeAsk =
      judge ??
      (async (prompt, label) => {
        const result = await runAssist(prompt, { backend, label });
        usedBackend = result.backend;
        return result.reply;
      });
    const result = await runProductionJudge(
      { english: prep.prompt, answer: text, reference: sentence.japanese, context: prep.context, targetGrammar },
      ask,
    );
    setBusy(false);
    if (result.ok) {
      setJudged({ judgement: result.judgement, backend: usedBackend });
    } else {
      setJudged(null);
      setProblem(result.problem);
    }
  }

  function record(rating: SelfRating) {
    const detail = buildAttemptDetail({
      prepVersion: prep.version,
      ladder,
      tries: Math.max(tries, 1),
      judged: judged ? { reply: judged.judgement.reply, telemetry: judged.judgement.telemetry, backend: judged.backend } : undefined,
      disagreed,
      startRung: rung,
      scaffoldShown,
      variation,
    });
    onEvent({
      id: createId('sl_event'),
      visitId,
      action: 'production_attempt',
      sentenceId: sentence.id,
      outcome: SELF_RATING_OUTCOME[rating],
      assessmentSource: 'self',
      learnerAnswer: finalAnswer.trim() || undefined,
      quietMode,
      production: detail,
    });
    setPhase('recorded');
  }

  /** Picking a rung opens what it shows; a hint already seen stays open (it cannot be unseen). */
  function chooseRung(next: Rung) {
    setRung(next);
    setLadder((l) => {
      const target = rungLadder(next, limits);
      return {
        vocabRevealed: Math.max(l.vocabRevealed, target.vocabRevealed),
        grammarLevel: Math.max(l.grammarLevel, target.grammarLevel) as 0 | 1 | 2,
        referenceShown: l.referenceShown,
      };
    });
  }

  const grammarLines = grammarHintLines(grammar, ladder.grammarLevel);
  const hints = visibleHints(prep.hints, ladder);
  const split = judged?.judgement.telemetry.split;

  return (
    <section className="panel stack" aria-label="Write it in Japanese" style={{ gap: '0.5rem' }}>
      <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
        <strong>{variation ? `Now change one thing: ${variation}` : 'Write it in Japanese'}</strong>
        <button type="button" onClick={onClose}>{variation ? 'Back to the first sentence' : 'Back to the walkthrough'}</button>
      </div>
      <div className="stack" style={{ gap: '0.15rem' }}>
        <div lang="en">
          {promptParts && markedCount > 0 ? (
            <strong>
              {promptParts.map((part, index) =>
                part.gap === undefined ? (
                  <span key={index}>{part.text}</span>
                ) : (
                  <mark key={index} aria-label={`Blank ${part.gap + 1}: ${part.text}`}>
                    {part.text}
                    {markedCount > 1 ? <sup>{part.gap + 1}</sup> : null}
                  </mark>
                ),
              )}
            </strong>
          ) : (
            <strong>{prep.prompt}</strong>
          )}
        </div>
        {contextText ? <div className="muted" aria-label="Context">{contextText}</div> : null}
      </div>

      {phase === 'writing' ? (
        <>
          {variation ? null : <label className="row muted" style={{ gap: '0.4rem', alignItems: 'center' }}>
            Start with
            <select aria-label="Starting support" value={rung} onChange={(event) => chooseRung(Number(event.target.value) as Rung)}>
              {offeredRungs.map((value) => <option key={value} value={value}>{RUNG_LABELS[value]}</option>)}
            </select>
          </label>}
          {gapSegments ? (
            <GapFill
              key="gaps"
              segments={gapSegments}
              onAssembled={setGapAnswer}
              onShown={setScaffoldShown}
              onCheck={() => setTries((n) => n + 1)}
            />
          ) : null}
          {pieces && !built ? (
            <PieceBuild
              key="pieces"
              pieces={pieces}
              onShown={setScaffoldShown}
              onDone={(text) => {
                setAnswer(text);
                setBuilt(true);
              }}
            />
          ) : null}
          {scaffolded ? null : (
            <>
              <textarea rows={2} lang="ja" aria-label="Your Japanese" value={answer} onChange={(event) => setAnswer(event.target.value)} />
              <div className="row" style={{ gap: '0.5rem', flexWrap: 'wrap' }}>
                <button type="button" className="primary" disabled={busy || !answer.trim()} onClick={() => void check()}>
                  {busy ? 'Checking…' : judged || problem ? 'Check again' : 'Check my Japanese'}
                </button>
                {ladder.vocabRevealed < limits.vocabTotal ? (
                  <button type="button" onClick={() => setLadder((l) => revealNext(l, 'vocab', limits))}>
                    Hint: next word ({ladder.vocabRevealed}/{limits.vocabTotal})
                  </button>
                ) : null}
                {ladder.grammarLevel < limits.grammarMax ? (
                  <button type="button" onClick={() => setLadder((l) => revealNext(l, 'grammar', limits))}>
                    {ladder.grammarLevel === 0 ? 'Hint: grammar' : 'Hint: grammar structure'}
                  </button>
                ) : null}
                {!ladder.referenceShown ? (
                  <button type="button" onClick={() => setLadder((l) => revealNext(l, 'reference', limits))}>Show the model</button>
                ) : null}
              </div>
            </>
          )}
          {scaffolded && !ladder.referenceShown ? (
            <div><button type="button" onClick={() => setLadder((l) => revealNext(l, 'reference', limits))}>Show the model</button></div>
          ) : null}

          {hints.length > 0 ? (
            <ul aria-label="Word hints" style={{ margin: 0, paddingLeft: '1.1rem' }}>
              {hints.map((hint) => <li key={hint.japanese}><span className="jp">{hint.japanese}</span> — {hint.meaning}</li>)}
            </ul>
          ) : null}
          {grammarLines.length > 0 ? (
            <ul aria-label="Grammar hints" style={{ margin: 0, paddingLeft: '1.1rem' }}>
              {grammarLines.map((line) => <li key={line} className="jp">{line}</li>)}
            </ul>
          ) : null}

          {judged ? (
            <div role="status" className="stack" style={{ gap: '0.2rem' }}>
              {split ? (
                <div>Not sure about this one — the checks disagreed. Compare with the model and judge for yourself.</div>
              ) : (
                <div>{VERDICT_TEXT[judged.judgement.reply.verdict]}</div>
              )}
              {judged.judgement.reply.positiveFeedback?.map((line) => <div key={line} className="muted">{line}</div>)}
              {judged.judgement.reply.minimalCorrection ? (
                <div><span className="muted">A small fix: </span><span className="jp">{judged.judgement.reply.minimalCorrection}</span></div>
              ) : null}
              {judged.judgement.reply.correctionExplanation ? <div className="muted">{judged.judgement.reply.correctionExplanation}</div> : null}
              <label className="row" style={{ gap: '0.3rem' }}>
                <input type="checkbox" checked={disagreed} onChange={(event) => setDisagreed(event.target.checked)} />
                I disagree with this feedback
              </label>
            </div>
          ) : null}
          {problem ? (
            <div role="status" className="muted">
              The checker isn&rsquo;t available ({problem}). Show the model and compare it yourself.
            </div>
          ) : null}
          {ladder.referenceShown ? <div><span className="muted">Model: </span><span className="jp jp-lg">{sentence.japanese}</span></div> : null}
          <button type="button" onClick={() => setPhase('rating')}>I&rsquo;m done — rate it</button>
        </>
      ) : (
        <>
          <div><span className="muted">Model: </span><span className="jp jp-lg">{sentence.japanese}</span></div>
          {finalAnswer.trim() ? <div><span className="muted">You wrote: </span><span className="jp">{finalAnswer.trim()}</span></div> : null}
          {phase === 'rating' ? (
            <div className="stack" style={{ gap: '0.3rem' }}>
              <div className="muted">How was that? Your choice; the checker doesn&rsquo;t decide.</div>
              <div className="row" style={{ gap: '0.5rem', flexWrap: 'wrap' }}>
                {(Object.keys(SELF_RATING_LABELS) as SelfRating[]).map((rating) => (
                  <button key={rating} type="button" className="primary" onClick={() => record(rating)}>{SELF_RATING_LABELS[rating]}</button>
                ))}
              </div>
            </div>
          ) : (
            <div className="stack" style={{ gap: '0.3rem' }}>
              <div role="status">Recorded. Your review schedule is unchanged.</div>
              {followUps.length > 0 ? (
                <div className="row" style={{ gap: '0.5rem', flexWrap: 'wrap' }}>
                  {followUps.map((item) => (
                    <button key={item.dimension} type="button" onClick={() => onFollowUp(item)}>
                      Try it with a different {item.dimension}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          )}
        </>
      )}
    </section>
  );
}
