/**
 * Automated extras for Quick import: once the sentences are settled, ask the
 * server-side assistant for each ticked extra (structure, comprehension,
 * particles, constructions, walkthroughs) over small ranges of sentences, and
 * focus targets once over the whole episode. Every piece is keyed by the
 * sentences' own handles (S-numbers), so ranges concatenate without any
 * remapping. Pieces are validated one at a time and handed to `onTaskDone` as
 * they land so a stopped run resumes where it left off; a piece gets
 * {@link MAX_ATTEMPTS_PER_CHUNK} tries and then the run stops for the user.
 */
import { MAX_ATTEMPTS_PER_CHUNK, isOutOfCreditsError, replyHead, runPool } from './assistChunks';
import {
  singleExtraBlock,
  type CombinedPromptOptions,
  type CombinedReplySections,
  type ExtraKind,
} from './combinedImportPrompt';
import { EPISODE_PREPARATION_VERSION, extractJson } from './episodePreparation';
import { formatGrammarPatternList, type GrammarPatternRef } from './grammarLinkReply';
import {
  describeBad,
  findBadHandles,
  jsonObject,
  mergeRepair,
  salvageTruncatedWalkthroughs,
  stripFences,
  type BadHandle,
} from './assistRepair';

/** Small pieces keep each call far below the 100k-input-token price step and cheap to retry. */
export const EXTRA_RANGE_SENTENCES = 10;
const CONTEXT_BEFORE = 3;
const CONTEXT_AFTER = 2;

export interface ExtrasSentence {
  handle: number;
  japanese: string;
  translation: string;
}

export interface ExtraTask {
  id: string;
  kind: ExtraKind;
  heading: string;
  /** Handles this piece must cover. */
  from: number;
  to: number;
  /** Inclusive positions in the sentence list that are shown (covered ± context). */
  shownFrom: number;
  shownTo: number;
  coveredFrom: number;
  coveredTo: number;
  /** Set when the piece covers scattered handles (ascending) rather than the whole from..to range. */
  handles?: number[];
}

/** Short human label for the sentences a piece covers, e.g. "S10–S20" or "40 sentences, S10–S900". */
export function describeTaskRange(task: Pick<ExtraTask, 'from' | 'to' | 'handles'>): string {
  return task.handles && task.handles.length > 1 && task.handles.length !== task.to - task.from + 1
    ? `${task.handles.length} sentences, S${task.from}–S${task.to}`
    : `S${task.from}–S${task.to}`;
}

const KIND_ORDER: ExtraKind[] = ['structure', 'comprehension', 'particles', 'grammar', 'production', 'constructions', 'walkthroughs', 'targets'];

export function planExtraTasks(
  sentences: ExtrasSentence[],
  options: CombinedPromptOptions,
  rangeSize = EXTRA_RANGE_SENTENCES,
): ExtraTask[] {
  const tasks: ExtraTask[] = [];
  if (sentences.length === 0) return tasks;
  for (const kind of KIND_ORDER) {
    if (!options[kind]) continue;
    const heading = singleExtraBlock(kind).heading;
    const size = kind === 'targets' ? sentences.length : rangeSize;
    for (let start = 0; start < sentences.length; start += size) {
      const end = Math.min(start + size, sentences.length) - 1;
      const from = sentences[start]!.handle;
      const to = sentences[end]!.handle;
      tasks.push({
        id: `${kind}:${from}-${to}`,
        kind,
        heading,
        from,
        to,
        coveredFrom: start,
        coveredTo: end,
        shownFrom: kind === 'targets' ? 0 : Math.max(0, start - CONTEXT_BEFORE),
        shownTo: kind === 'targets' ? sentences.length - 1 : Math.min(sentences.length - 1, end + CONTEXT_AFTER),
      });
    }
  }
  return tasks;
}

/** Per-run inputs some extras need besides the sentences (the grammar extra is told the learner's known patterns). */
export interface ExtraPromptContext {
  grammarPatterns?: readonly GrammarPatternRef[];
}

export function buildExtraPrompt(
  task: ExtraTask,
  sentences: ExtrasSentence[],
  feedback: string[] = [],
  context: ExtraPromptContext = {},
): string {
  const block = singleExtraBlock(task.kind);
  const lines = block.lines.map((line) =>
    line
      .replace('in "STRUCTURE THESE"', 'in the requested range')
      .replace('Cover every sentence from PART 1', 'Cover every sentence in the requested range')
      .replace('You have the whole transcript above', 'You have the neighbouring sentences below')
      .replace(/PART 1/g, 'the numbered sentences')
      // Headers cite the S-number, but the shared examples say "Sentence 1": models copy that and count from 1.
      .replace(
        /^(Under each "=== Sentence N ===" header)(?! \(N =)/,
        `$1 (N = the S-number shown, e.g. "=== Sentence ${task.from} ===", never a count from 1)`,
      )
      .replace(/^=== Sentence 1 ===$/, `=== Sentence ${task.from} ===`),
  );
  const wanted = task.handles ? new Set(task.handles) : null;
  const range =
    task.kind === 'targets'
      ? 'Work across ALL the sentences below.'
      : wanted
        ? `Work on ONLY these ${wanted.size} sentences: ${task.handles!.map((handle) => `S${handle}`).join(', ')}. They are scattered through the text, so groups are separated by a line reading "...". Sentences marked (context) are shown for reference — do not produce any output for them.`
        : `Work on ONLY S${task.from} to S${task.to}. Sentences marked (context) are shown for reference — do not produce any output for them.`;
  let shown: string[];
  if (wanted) {
    const positions = new Set<number>();
    sentences.forEach((sentence, index) => {
      if (!wanted.has(sentence.handle)) return;
      for (
        let at = Math.max(0, index - CONTEXT_BEFORE);
        at <= Math.min(sentences.length - 1, index + CONTEXT_AFTER);
        at++
      )
        positions.add(at);
    });
    shown = [];
    let previous = -2;
    for (const position of [...positions].sort((a, b) => a - b)) {
      if (previous >= 0 && position !== previous + 1) shown.push('...');
      const sentence = sentences[position]!;
      shown.push(
        `${wanted.has(sentence.handle) ? '' : '(context) '}S${sentence.handle} ${sentence.japanese} || ${sentence.translation}`,
      );
      previous = position;
    }
  } else {
    shown = sentences.slice(task.shownFrom, task.shownTo + 1).map((sentence, offset) => {
      const position = task.shownFrom + offset;
      const covered = position >= task.coveredFrom && position <= task.coveredTo;
      return `${covered ? '' : '(context) '}S${sentence.handle} ${sentence.japanese} || ${sentence.translation}`;
    });
  }
  return [
    "You are helping prepare a Japanese episode for study. The episode's sentences are listed below, each numbered S<n>.",
    '',
    `TASK — ${block.heading}.`,
    ...lines,
    '',
    range,
    'Reply with the result as plain text in your message — no attachment, no code fence, no files written, and no commentary.',
    ...(feedback.length > 0
      ? [
          '',
          'A previous answer for this could not be used. Fix these problems this time:',
          ...feedback.map((line) => `- ${line}`),
        ]
      : []),
    '',
    ...(task.kind === 'grammar'
      ? ['--- known patterns ---', ...formatGrammarPatternList(context.grammarPatterns ?? []), '']
      : []),
    '--- sentences ---',
    ...shown,
    '',
  ].join('\n');
}

/** Names the likely cause in the retry prompt when a JSON reply stopped before its closing braces. */
function cutOffHint(task: ExtraTask, reply: string, problem: string): string {
  const text = stripFences(reply);
  const unclosed = text.startsWith('{') && !text.endsWith('}');
  return task.kind === 'walkthroughs' && unclosed
    ? 'The reply was cut off before the JSON ended — keep each sentence\'s walkthrough compact so every sentence fits.'
    : problem;
}

function parseDetail(text: string): string {
  try {
    extractJson(text);
    return 'not a JSON object';
  } catch (err) {
    return (err instanceof Error ? err.message : 'parse error').replace(/ Ask the AI.*$/, '');
  }
}

/** Returns an error message when `reply` can't be used for `task`, else null. */
export function validateExtraReply(task: ExtraTask, reply: string): string | null {
  const text = stripFences(reply);
  if (!text) return 'The reply was empty.';
  switch (task.kind) {
    case 'targets': {
      const object = jsonObject(text);
      return object && Array.isArray(object.targets)
        ? null
        : 'The reply was not the expected JSON with a "targets" list.';
    }
    case 'constructions': {
      const object = jsonObject(text);
      const value = object?.constructions;
      return value && typeof value === 'object' && !Array.isArray(value)
        ? null
        : 'The reply was not the expected JSON with a "constructions" object.';
    }
    case 'walkthroughs': {
      const object = jsonObject(text);
      const value = object?.walkthroughs;
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return object
          ? 'The reply was JSON but has no "walkthroughs" object.'
          : `The reply was not valid JSON (${parseDetail(text)}).`;
      }
      return `S${task.to}` in value
        ? null
        : `The walkthroughs stop before S${task.to} — the reply was probably cut off.`;
    }
    case 'structure':
      if (!new RegExp(`(^|\\n)\\s*S${task.to}\\s*\\|`).test(text)) {
        return `The structure lines stop before S${task.to} — the reply was probably cut off.`;
      }
      return null;
    case 'comprehension':
    case 'particles':
    case 'grammar':
    case 'production':
      return new RegExp(`=+\\s*Sentence\\s+${task.to}\\s*=+`, 'i').test(text)
        ? null
        : `The reply stops before "Sentence ${task.to}" — it was probably cut off.`;
  }
}

/** Joins the finished pieces (by task id) into the reply sections the commit step already understands. */
export function mergeExtraReplies(
  tasks: ExtraTask[],
  replies: Readonly<Record<string, string>>,
): CombinedReplySections {
  const text = (kind: ExtraKind) =>
    tasks.filter((task) => task.kind === kind && replies[task.id]).map((task) => stripFences(replies[task.id]!));
  const pack: Record<string, unknown> = {
    version: EPISODE_PREPARATION_VERSION,
  };
  const targets = text('targets')[0];
  if (targets) pack.targets = (jsonObject(targets)?.targets as unknown[]) ?? [];
  for (const kind of ['constructions', 'walkthroughs'] as const) {
    const pieces = text(kind);
    if (pieces.length === 0) continue;
    pack[kind] = Object.assign({}, ...pieces.map((piece) => (jsonObject(piece)?.[kind] as object) ?? {}));
  }
  return {
    sentences: '',
    pack: Object.keys(pack).length > 1 ? JSON.stringify(pack) : '',
    structure: text('structure').join('\n'),
    comprehension: text('comprehension').join('\n\n'),
    particles: text('particles').join('\n\n'),
    ...(text('grammar').length > 0 ? { grammar: text('grammar').join('\n\n') } : {}),
    ...(text('production').length > 0 ? { production: text('production').join('\n\n') } : {}),
  };
}

export interface ExtraProgress {
  task: ExtraTask;
  position: number;
  total: number;
  attempt: number;
  backend: string | null;
}

export interface ExtraRunResult {
  replies: Record<string, string>;
  /** First piece that could not be completed. */
  failure: { task: ExtraTask; error: string } | null;
  /** Every piece that could not be completed; the run carries on past a failed piece. */
  failures: { task: ExtraTask; error: string }[];
  cancelled: boolean;
}

/** Extra asks, per finished piece, for just the sentences the importer would drop. */
export const MAX_REPAIR_ROUNDS = 2;

export async function runExtraTasks(input: {
  tasks: ExtraTask[];
  sentences: ExtrasSentence[];
  /** Replies kept from an earlier run, by task id. */
  replies: Readonly<Record<string, string>>;
  run: (prompt: string, label?: string) => Promise<{ reply: string; backend: string | null }>;
  onTaskDone: (taskId: string, reply: string) => void;
  onProgress: (progress: ExtraProgress) => void;
  /** Optional activity-log line (rejected reply, failed call, saved part). */
  onNote?: (text: string) => void;
  isCancelled: () => boolean;
  /** Pieces asked for at once (default 1). A credit-exhaustion failure stops new pieces; those in flight still finish and are kept. */
  concurrency?: number;
  /** The learner's patterns, shown to the grammar extra. */
  grammarPatterns?: readonly GrammarPatternRef[];
}): Promise<ExtraRunResult> {
  const replies: Record<string, string> = {};
  const failures: ExtraRunResult['failures'] = [];
  const result = (cancelled = false): ExtraRunResult => ({
    replies,
    failure: failures[0] ?? null,
    failures,
    cancelled,
  });
  const orderOf = (task: ExtraTask) => input.tasks.findIndex((t) => t.id === task.id);
  for (const task of input.tasks) {
    const kept = input.replies[task.id];
    if (kept) replies[task.id] = kept;
  }
  let cancelled = false;
  let stopAll = false;
  const doTask = async (position: number): Promise<void> => {
    const task = input.tasks[position]!;
    let lastError = '';
    let outOfCredits = false;
    let accepted: string | null = null;
    const label = `${task.heading.toLowerCase()} ${describeTaskRange(task)}`;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS_PER_CHUNK; attempt++) {
      if (input.isCancelled()) {
        cancelled = true;
        return;
      }
      input.onProgress({
        task,
        position,
        total: input.tasks.length,
        attempt,
        backend: null,
      });
      try {
        const { reply, backend } = await input.run(
          buildExtraPrompt(task, input.sentences, lastError ? [lastError] : [], { grammarPatterns: input.grammarPatterns }),
          `${label}, attempt ${attempt}`,
        );
        input.onProgress({
          task,
          position,
          total: input.tasks.length,
          attempt,
          backend,
        });
        const problem = validateExtraReply(task, reply);
        const salvaged = problem && task.kind === 'walkthroughs' ? salvageTruncatedWalkthroughs(reply) : null;
        if (salvaged) {
          // Cut off mid-reply: keep the finished sentences; the fix-up below re-asks for the rest.
          accepted = salvaged;
          input.onNote?.(`${label}: reply was cut off — kept the sentences that finished`);
          break;
        }
        if (problem) {
          lastError = cutOffHint(task, reply, problem);
          input.onNote?.(`${label}: reply rejected (${problem}) — attempt ${attempt} of ${MAX_ATTEMPTS_PER_CHUNK}; reply began: ${replyHead(reply)}`);
          continue;
        }
        accepted = reply;
        input.onNote?.(`${label}: received (${backend ?? 'assistant'})`);
        break;
      } catch (err) {
        if (input.isCancelled()) {
          cancelled = true;
          return;
        }
        lastError = err instanceof Error ? err.message : 'Assistant failed';
        input.onNote?.(`${label}: call failed (${lastError}) — attempt ${attempt} of ${MAX_ATTEMPTS_PER_CHUNK}`);
        if (isOutOfCreditsError(lastError)) {
          outOfCredits = true;
          break;
        }
      }
    }
    if (accepted === null) {
      failures.push({ task, error: lastError });
      // Out of credits fails every later piece too; anything else may still succeed on the next piece.
      if (outOfCredits) stopAll = true;
      return;
    }

    // Ask again for only the sentences the importer would discard, then keep what landed.
    for (let round = 1; round <= MAX_REPAIR_ROUNDS; round++) {
      const bad = findBadHandles(task, accepted, input.sentences);
      if (bad.length === 0) break;
      if (input.isCancelled()) {
        cancelled = true;
        return;
      }
      const handles = bad.map((item) => item.handle);
      const repairTask: ExtraTask = {
        ...task,
        handles,
        from: Math.min(...handles),
        to: Math.max(...handles),
      };
      input.onProgress({
        task: repairTask,
        position,
        total: input.tasks.length,
        attempt: round + 1,
        backend: null,
      });
      try {
        const { reply } = await input.run(
          buildExtraPrompt(repairTask, input.sentences, describeBad(bad), { grammarPatterns: input.grammarPatterns }),
          `${label}, fix-up ${round + 1}`,
        );
        let problem = validateExtraReply(repairTask, reply);
        let repairReply = reply;
        if (problem && task.kind === 'walkthroughs') {
          const salvaged = salvageTruncatedWalkthroughs(reply);
          if (salvaged) {
            repairReply = salvaged;
            problem = null;
          }
        }
        if (problem) {
          input.onNote?.(
            `${label}: fix-up for ${handles.length} sentence${handles.length === 1 ? '' : 's'} rejected (${problem})`,
          );
          continue;
        }
        accepted = mergeRepair(task.kind, accepted, repairReply, new Set(handles));
        input.onNote?.(`${label}: re-asked for ${handles.length} sentence${handles.length === 1 ? '' : 's'}`);
      } catch (err) {
        if (input.isCancelled()) {
          cancelled = true;
          return;
        }
        input.onNote?.(`${label}: fix-up call failed (${err instanceof Error ? err.message : 'Assistant failed'})`);
        break;
      }
    }
    const left: BadHandle[] = findBadHandles(task, accepted, input.sentences);
    replies[task.id] = accepted;
    input.onTaskDone(task.id, accepted);
    input.onNote?.(
      left.length > 0
        ? `${label}: saved, but ${left.length} sentence${left.length === 1 ? '' : 's'} still unusable (${left
            .slice(0, 5)
            .map((item) => `S${item.handle}`)
            .join(', ')}${left.length > 5 ? '…' : ''})`
        : `${label}: saved`,
    );
  };

  const pending = input.tasks.flatMap((task, position) => (replies[task.id] ? [] : [position]));
  await runPool(pending, input.concurrency ?? 1, doTask, () => cancelled || stopAll);
  failures.sort((a, b) => orderOf(a.task) - orderOf(b.task));
  if (cancelled) return result(true);
  return result();
}
