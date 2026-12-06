/**
 * Calibration run for the production judge (src/lib/productionJudge.ts).
 * Sends each calibration case through Stage A (blind) then Stage B on the box
 * /assist job path, and reports agreement with the allowed verdicts.
 *
 *   npx tsx scripts/production-judge-eval.ts --api http://host:port --dir /tmp/judge-eval \
 *     [--arm codex:@codex] [--arm claude:@claude] [--only gram-01,ok-01] [--votes 3] [--report]
 *
 * Read-only against the app: it writes only `<dir>/results.jsonl`. Re-running skips
 * (case, arm) pairs already recorded; failures are not recorded so they retry.
 * `--report` summarises an existing results.jsonl without calling any model.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  PRODUCTION_JUDGE_VERSION,
  buildStageAPrompt,
  buildStageBPrompt,
  parseStageA,
  combineJudgements,
  parseStageB,
  scoreCase,
  type JudgeTelemetry,
  type JudgeVerdict,
  type JudgeCase,
  type StageBReply,
} from '../src/lib/productionJudge';
import { JUDGE_CASES } from '../src/lib/productionJudgeCases';

const POLL_MS = 2000;
const MAX_WAIT_MS = 15 * 60 * 1000;

function flags(name: string): string[] {
  const out: string[] = [];
  process.argv.forEach((arg, index) => {
    if (arg === `--${name}` && process.argv[index + 1]) out.push(process.argv[index + 1]!);
  });
  return out;
}
const flag = (name: string) => flags(name)[0];
const has = (name: string) => process.argv.includes(`--${name}`);

interface Arm {
  label: string;
  model: string | undefined;
  backend: string | undefined;
}

/** `label[:model][@backend]`. Normally an arm is just a backend (`codex@codex`); bare `default` = the box's auto order, like the app's assistant. */
function parseArm(text: string): Arm {
  const [label, rest = ''] = text.split(':');
  const [model, backend] = rest.split('@');
  return { label: label!, model: model || undefined, backend: backend || undefined };
}

interface Row {
  caseId: string;
  arm: string;
  version: number;
  verdict: StageBReply['verdict'] | null;
  targetGrammar: StageBReply['targetGrammarAssessment'] | null;
  pass: boolean;
  overAccepted: boolean;
  falseRejected: boolean;
  targetMismatch: boolean;
  correction: string | null;
  meaningMatch?: StageBReply['meaningMatch'];
  grammarAssessment?: StageBReply['grammarAssessment'];
  naturalness?: StageBReply['naturalnessAssessment'];
  comparison?: string;
  telemetry?: JudgeTelemetry;
  /** Whether each individual vote was an allowed verdict (before combining). */
  votePass?: boolean[];
  error?: string;
  at: string;
}

async function ask(api: string, arm: Arm, prompt: string): Promise<string> {
  const created = await fetch(`${api}/assist`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, backend: arm.backend, model: arm.model }),
  });
  if (!created.ok) throw new Error(`assist create failed: ${created.status}`);
  const { assistId } = (await created.json()) as { assistId: string };
  const deadline = Date.now() + MAX_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    const poll = await fetch(`${api}/assist/${assistId}`);
    if (!poll.ok) throw new Error(`assist poll failed: ${poll.status}`);
    const body = (await poll.json()) as { status: string; reply?: string; error?: string };
    if (body.status === 'done') return body.reply ?? '';
    if (body.status === 'error') throw new Error(body.error ?? 'assist error');
  }
  throw new Error('assist timed out');
}

async function judge(api: string, arm: Arm, testCase: JudgeCase, votes: number): Promise<Row> {
  const base = { caseId: testCase.id, arm: arm.label, version: PRODUCTION_JUDGE_VERSION, at: new Date().toISOString() };
  const fail = (error: string): Row => ({
    ...base,
    verdict: null,
    targetGrammar: null,
    pass: false,
    overAccepted: false,
    falseRejected: false,
    targetMismatch: false,
    correction: null,
    error,
  });
  const aReply = await ask(api, arm, buildStageAPrompt(testCase.answer));
  const a = parseStageA(aReply);
  if (!a.ok) return fail(`stage A: ${a.problem}`);
  const stageBPrompt = buildStageBPrompt({
    english: testCase.english,
    context: testCase.context,
    reference: testCase.reference,
    targetGrammar: testCase.targetGrammar,
    answer: testCase.answer,
    stageA: a.value,
  });
  const bReply = await ask(api, arm, stageBPrompt);
  const b = parseStageB(bReply);
  if (!b.ok) return fail(`stage B: ${b.problem}`);
  // Extra votes re-run Stage B (the judging step) on the same Stage A analysis.
  const replies: StageBReply[] = [b.value];
  for (let vote = 1; vote < votes; vote++) {
    const again = parseStageB(await ask(api, arm, stageBPrompt));
    if (again.ok) replies.push(again.value);
  }
  const combined = combineJudgements(replies)!;
  return {
    ...base,
    verdict: combined.reply.verdict,
    targetGrammar: combined.reply.targetGrammarAssessment,
    ...scoreCase(testCase, combined.reply),
    correction: combined.reply.minimalCorrection,
    meaningMatch: combined.reply.meaningMatch,
    grammarAssessment: combined.reply.grammarAssessment,
    naturalness: combined.reply.naturalnessAssessment,
    comparison: combined.reply.comparison,
    telemetry: combined.telemetry,
    votePass: replies.map((reply) => testCase.allowed.includes(reply.verdict as JudgeVerdict)),
  };
}

function readRows(file: string): Row[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Row);
}

function report(rows: Row[]): void {
  const byArm = new Map<string, Row[]>();
  for (const row of rows) {
    const key = `${row.arm} (judge v${row.version})`;
    byArm.set(key, [...(byArm.get(key) ?? []), row]);
  }
  for (const [arm, armRows] of byArm) {
    const judged = armRows.filter((row) => !row.error);
    const count = (pick: (row: Row) => boolean) => judged.filter(pick).length;
    console.log(`\n== ${arm}: ${judged.length}/${armRows.length} judged ==`);
    console.log(`agreement        ${count((r) => r.pass)}/${judged.length}`);
    console.log(`false rejections ${count((r) => r.falseRejected)}   (must be 0 to ship)`);
    console.log(`over-accepted    ${count((r) => r.overAccepted)}`);
    console.log(`target mismatch  ${count((r) => r.targetMismatch)}`);
    const withVotes = judged.filter((r) => r.telemetry);
    if (withVotes.length) {
      const single = withVotes.flatMap((r) => r.votePass ?? []);
      console.log(`votes per case   ${(single.length / withVotes.length).toFixed(1)}`);
      console.log(`single-vote agreement ${single.filter(Boolean).length}/${single.length}  (combined ${count((r) => r.pass)}/${judged.length})`);
      console.log(`split votes      ${withVotes.filter((r) => r.telemetry!.split).length}/${withVotes.length}`);
      console.log(`not unanimous    ${withVotes.filter((r) => !r.telemetry!.unanimous).length}/${withVotes.length}`);
      console.log(`wrong softened   ${withVotes.filter((r) => r.telemetry!.wrongDowngraded).length}/${withVotes.length}`);
    }
    for (const row of judged.filter((r) => !r.pass)) {
      const testCase = JUDGE_CASES.find((c) => c.id === row.caseId);
      console.log(`  MISS ${row.caseId}: got ${row.verdict}, allowed ${testCase?.allowed.join('|')}${row.targetMismatch ? ` (target ${row.targetGrammar})` : ''}`);
    }
  }
}

async function main(): Promise<void> {
  const dir = flag('dir') ?? './judge-eval';
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'results.jsonl');
  if (has('report')) return report(readRows(file));

  const api = flag('api');
  if (!api) throw new Error('--api <assist base url> is required (or use --report)');
  const arms = (flags('arm').length ? flags('arm') : ['default']).map(parseArm);
  const votes = Math.max(1, Number(flag('votes') ?? 1) || 1);
  const only = flag('only')?.split(',');
  const cases = JUDGE_CASES.filter((c) => !only || only.includes(c.id));
  const done = new Set(readRows(file).map((row) => `${row.caseId}|${row.arm}|${row.version}`));

  let consecutiveFailures = 0;
  for (const arm of arms) {
    for (const testCase of cases) {
      if (done.has(`${testCase.id}|${arm.label}|${PRODUCTION_JUDGE_VERSION}`)) continue;
      try {
        const row = await judge(api, arm, testCase, votes);
        if (row.error) {
          console.log(`SKIP ${arm.label} ${testCase.id}: ${row.error}`);
          if (++consecutiveFailures >= 3) throw new Error('three malformed replies in a row; stopping');
          continue;
        }
        consecutiveFailures = 0;
        appendFileSync(file, `${JSON.stringify(row)}\n`);
        console.log(`${row.pass ? 'ok  ' : 'MISS'} ${arm.label} ${testCase.id}: ${row.verdict}`);
      } catch (error) {
        console.log(`SKIP ${arm.label} ${testCase.id}: ${(error as Error).message}`);
        if (++consecutiveFailures >= 3) throw new Error('three failures in a row; stopping');
      }
    }
  }
  report(readRows(file));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
