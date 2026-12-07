/**
 * Runs the production judge (see productionJudge.ts) through an injected `ask`
 * function, normally `runAssist` on the box with the learner-chosen backend.
 * Stage A sees only the learner's Japanese; Stage B is then run `votes` times on
 * that analysis and the replies are combined (majority + meaning-match guard).
 * Votes that fail to parse are dropped; if Stage A or every vote fails, the
 * result says so and the caller falls back to showing the reference. Never
 * writes data and never grades anything.
 */
import {
  buildStageAPrompt,
  buildStageBPrompt,
  combineJudgements,
  parseStageA,
  parseStageB,
  type CombinedJudgement,
  type ProductionContext,
  type StageBReply,
} from './productionJudge';

export type JudgeAsk = (prompt: string, label: string) => Promise<string>;

export interface RunJudgeInput {
  english: string;
  answer: string;
  reference: string;
  context?: ProductionContext;
  targetGrammar?: string;
  /** Stage B runs this many times; 3 is the calibrated default. */
  votes?: number;
}

export type RunJudgeResult = { ok: true; judgement: CombinedJudgement } | { ok: false; problem: string };

export async function runProductionJudge(input: RunJudgeInput, ask: JudgeAsk): Promise<RunJudgeResult> {
  let stageAReply: string;
  try {
    stageAReply = await ask(buildStageAPrompt(input.answer), 'production judge: analysis');
  } catch (error) {
    return { ok: false, problem: error instanceof Error ? error.message : String(error) };
  }
  const stageA = parseStageA(stageAReply);
  if (!stageA.ok) return { ok: false, problem: `Analysis unusable: ${stageA.problem}` };

  const stageBPrompt = buildStageBPrompt({
    english: input.english,
    context: input.context,
    reference: input.reference,
    targetGrammar: input.targetGrammar,
    answer: input.answer,
    stageA: stageA.value,
  });
  const votes = Math.max(1, input.votes ?? 3);
  const settled = await Promise.allSettled(
    Array.from({ length: votes }, (_, index) => ask(stageBPrompt, `production judge: vote ${index + 1}`)),
  );
  const replies: StageBReply[] = [];
  let lastProblem = 'No judgement came back.';
  for (const outcome of settled) {
    if (outcome.status === 'rejected') {
      lastProblem = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
      continue;
    }
    const parsed = parseStageB(outcome.value);
    if (parsed.ok) replies.push(parsed.value);
    else lastProblem = parsed.problem;
  }
  const judgement = combineJudgements(replies);
  return judgement ? { ok: true, judgement } : { ok: false, problem: lastProblem };
}
