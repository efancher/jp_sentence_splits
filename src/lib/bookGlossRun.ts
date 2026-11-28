/**
 * Box-side word-gloss run for an existing book: one narrow assistant call per sentence
 * (see `glossPrompt.ts`), `concurrency` at a time. Pure and node-safe like
 * `bookAssistRun.ts`; the browser plans which sentences need glosses, the box works
 * through them, and the browser applies each finished reply when it next looks. Every
 * finished reply is kept in the run state (keyed by sentence id in `extraReplies`) so a
 * stopped run resumes without repeating work.
 */
import { clampConcurrency, describeStop, runPool } from './assistChunks';
import { logPatch, parallelProgress, type AssistRunState } from './assistRun';
import { buildGlossPrompt, type GlossWordInput } from './glossPrompt';

export interface BookGlossSentence {
  /** Local sentence id; the key of the finished reply. */
  id: string;
  japanese: string;
  words: GlossWordInput[];
}

export interface BookGlossRunSpec {
  glossSentences: BookGlossSentence[];
  concurrency?: number;
}

/** Stop after this many assistant calls fail in a row (out of credits, box offline): retrying cannot help. */
export const MAX_CONSECUTIVE_GLOSS_FAILURES = 3;

export async function runBookGlossPipeline(input: {
  spec: BookGlossRunSpec;
  state: AssistRunState;
  run: (prompt: string, label?: string) => Promise<{ reply: string; backend: string | null }>;
  save: (state: AssistRunState) => void;
  isCancelled: () => boolean;
}): Promise<AssistRunState> {
  const { spec, state } = input;
  const update = (patch: Partial<AssistRunState>) => {
    Object.assign(state, patch, { updatedAt: Date.now() });
    input.save(state);
  };
  const total = spec.glossSentences.length;
  const pending = spec.glossSentences.filter((sentence) => state.extraReplies[sentence.id] === undefined);
  update({ status: 'running', phase: 'extras', failure: null });
  let failedInARow = 0;
  let lastError = '';
  const concurrency = clampConcurrency(spec.concurrency);
  const finished = () => Object.keys(state.extraReplies).length;
  await runPool(
    pending,
    concurrency,
    async (sentence) => {
      try {
        const { reply } = await input.run(buildGlossPrompt(sentence.japanese, sentence.words), `glosses ${sentence.id.slice(0, 8)}`);
        failedInARow = 0;
        update({ extraReplies: { ...state.extraReplies, [sentence.id]: reply } });
        update({ progress: parallelProgress('Glosses', finished(), total, Math.min(concurrency, total - finished())) });
      } catch (error) {
        if (input.isCancelled()) return;
        failedInARow += 1;
        lastError = error instanceof Error ? error.message : 'Assistant call failed.';
        update(logPatch(state, `Gloss call failed: ${lastError}`));
      }
    },
    () => input.isCancelled() || failedInARow >= MAX_CONSECUTIVE_GLOSS_FAILURES,
  );
  if (input.isCancelled()) {
    update({ status: 'cancelled', progress: 'Stopped.' });
  } else if (failedInARow >= MAX_CONSECUTIVE_GLOSS_FAILURES) {
    update({
      status: 'failed',
      progress: '',
      failure: describeStop('word glosses', lastError, `${finished()} of ${total} sentences done`),
    });
  } else {
    // A sentence whose call failed in isolation stays unfinished; starting again from the page retries it.
    update({ status: 'done', phase: null, progress: '' });
  }
  return state;
}
