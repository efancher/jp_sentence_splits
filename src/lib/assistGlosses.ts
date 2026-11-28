/**
 * Word glosses via the box assistant (`/assist`): one narrow call per sentence
 * asking ONLY for a short in-context English meaning per word, as a JSON array
 * validated mechanically (expression must be one that was asked for, meaning
 * non-empty). Fail-open: an unreachable box or a malformed reply yields no
 * glosses and never throws. The prompt and parser live in `glossPrompt.ts`.
 */
import { buildGlossPrompt, parseGlosses, type GlossWordInput, type WordGloss } from './glossPrompt';
import { runAssist } from './miningApi';

export { buildGlossPrompt, parseGlosses };
export type { GlossWordInput, WordGloss };

/** Ask the assistant to gloss `words` in `sentence`. Returns [] on any failure. */
export async function glossWordsViaAssist(sentence: string, words: readonly GlossWordInput[]): Promise<WordGloss[]> {
  if (!sentence.trim() || words.length === 0) return [];
  try {
    const { reply } = await runAssist(buildGlossPrompt(sentence, words));
    return parseGlosses(reply, words);
  } catch {
    return [];
  }
}
