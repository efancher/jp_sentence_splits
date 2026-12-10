/**
 * Pure (node-safe) half of word glossing: the prompt and the validated reply parser.
 * Kept apart from `assistGlosses.ts`, which imports the browser-only mining client, so
 * the box-side run script can use it.
 */

export interface GlossWordInput {
  expression: string;
  reading?: string;
  surface?: string;
}

export interface WordGloss {
  expression: string;
  meaning: string;
}

const MAX_WORDS = 40;
const MAX_MEANING_CHARS = 120;

export function buildGlossPrompt(sentence: string, words: readonly GlossWordInput[]): string {
  const lines = words.slice(0, MAX_WORDS).map((word) => {
    const extras = [word.reading ? `reading ${word.reading}` : '', word.surface && word.surface !== word.expression ? `appears as ${word.surface}` : '']
      .filter(Boolean)
      .join(', ');
    return `- ${word.expression}${extras ? ` (${extras})` : ''}`;
  });
  return [
    'You are a Japanese dictionary. Give a short English gloss for each word below, for the sense it has IN THIS SENTENCE (not its first dictionary sense).',
    '',
    `SENTENCE: ${sentence}`,
    '',
    'WORDS (dictionary form):',
    ...lines,
    '',
    'Rules: 1-5 words per gloss, dictionary style (verbs as "to ...", no trailing period), no commentary. Copy each word EXACTLY as written in the list (dictionary form, not the inflected form it takes in the sentence) into `expression`.',
    'Output ONLY a JSON array, no markdown fences, no other text:',
    '[{"expression": "...", "meaning": "..."}]',
  ].join('\n');
}

/** Extract the JSON array and keep only entries for requested expressions with a usable meaning. */
export function parseGlosses(reply: string, words: readonly GlossWordInput[]): WordGloss[] {
  const match = reply.match(/\[[\s\S]*\]/);
  if (!match) return [];
  let data: unknown;
  try {
    data = JSON.parse(match[0]);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const asked = new Set(words.map((word) => word.expression));
  // Models often echo the inflected form shown in the sentence (囲ま for 囲む) despite the instructions.
  const bySurface = new Map<string, string>();
  const ambiguousSurfaces = new Set<string>();
  for (const word of words) {
    if (!word.surface || word.surface === word.expression) continue;
    if (bySurface.has(word.surface) && bySurface.get(word.surface) !== word.expression) ambiguousSurfaces.add(word.surface);
    bySurface.set(word.surface, word.expression);
  }
  const seen = new Set<string>();
  const out: WordGloss[] = [];
  for (const raw of data) {
    if (typeof raw !== 'object' || raw === null) continue;
    const entry = raw as Record<string, unknown>;
    const given = typeof entry.expression === 'string' ? entry.expression.trim() : '';
    const expression = asked.has(given) ? given : !ambiguousSurfaces.has(given) ? (bySurface.get(given) ?? given) : given;
    const meaning = typeof entry.meaning === 'string' ? entry.meaning.trim().slice(0, MAX_MEANING_CHARS) : '';
    if (!meaning || !asked.has(expression) || seen.has(expression)) continue;
    seen.add(expression);
    out.push({ expression, meaning });
  }
  return out;
}
