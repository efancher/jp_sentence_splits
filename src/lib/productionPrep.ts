// Book-assistant "production prep" extra: for each sentence, an English prompt the learner translates back into
// Japanese, the situation it is said in, and the Japanese pieces (with glosses) that a hint ladder can reveal.
// Kept free of database imports so the box-side assist run can use it.

export interface ProductionHint {
  /** Exact text from the sentence. */
  japanese: string;
  /** What this piece means in English, short. */
  meaning: string;
  /** The exact words of the English prompt this piece covers (when the prep named them), so a cloze can mark them. */
  english?: string;
}

/** The one thing a variation changes about the sentence; everything else stays the same. */
export const VARIATION_DIMENSIONS = ['tense', 'politeness', 'subject', 'negation'] as const;
export type VariationDimension = (typeof VARIATION_DIMENSIONS)[number];

/** A follow-up prompt on the same construction with one dimension changed, with its own model answer. */
export interface ProductionVariation {
  dimension: VariationDimension;
  /** English for the changed sentence (no Japanese). */
  prompt: string;
  /** The model Japanese for that prompt. */
  answer: string;
}

export const MAX_VARIATIONS = 2;

/** Safety bound on hints kept per sentence, so a runaway reply cannot bloat the row. Long sentences legitimately need many. */
export const MAX_HINTS = 16;

export interface ProductionPrep {
  /** Natural English for the learner to put into Japanese. */
  prompt: string;
  /** Who says it to whom, and how formal: fed to the judge as its context. */
  context: { speaker?: string; listener?: string; register?: string; setting?: string };
  /** Pieces in sentence order, each revealable as a hint. */
  hints: ProductionHint[];
  /** Optional follow-ups that keep the construction and change one dimension (see VARIATION_DIMENSIONS). */
  variations?: ProductionVariation[];
  version: number;
}

/** 4: hints carry the English span they cover (English-marked cloze). Older prep is flagged "outdated" per book, never re-prepped automatically. */
export const PRODUCTION_PREP_VERSION = 4;
export const PRODUCTION_PREP_HEADING = 'PRODUCTION';

export const PRODUCTION_INSTRUCTION_LINES: string[] = [
  'For each sentence write what a learner needs to translate it from English back into Japanese from memory.',
  'PROMPT is natural English that carries the meaning and tone of the sentence (not a word-for-word gloss). Keep what the',
  'learner must express (who does what, tense, politeness, nuance) and drop nothing that changes the meaning. Do not',
  'include any Japanese in the PROMPT.',
  'SPEAKER, LISTENER and REGISTER say who is talking to whom and how formally (e.g. casual, polite, honorific, blunt, written);',
  'SETTING is optional, one short line of situation. Use "unknown" when the sentence and its neighbours do not show it;',
  'never invent a relationship.',
  'Then list HINT lines, in sentence order, covering the WHOLE sentence: one per content word (nouns, verbs, adjectives,',
  'adverbs, names, numbers and counters) and one per grammar construction, written "HINT: <exact text from the sentence> |',
  '<short English meaning> | <the exact words from your PROMPT that this piece covers>". The last field is copied letter for',
  'letter from the PROMPT (e.g. "breakfast", "this morning"); leave it out when the PROMPT has no matching words. Include basic words too (私, 日本, 人, 食べる): a learner writing the sentence from scratch',
  'needs a cue for every part, and a word left without a hint is something the learner must guess with no cue at all.',
  'Copy the text EXACTLY from the sentence, as it appears there (inflected, not the dictionary form), and never let two hints',
  'overlap. Attach a particle or ending to its word only when it is part of the construction being glossed (e.g. "ときは",',
  '"食べていました"); otherwise skip bare particles and です/ます. Keep each meaning to a few words (under about eight).',
  'Short sentences usually need 2-5 hints, long ones as many as they have content words (often 8-14). Never drop a content',
  'word to save space.',
  'Optionally add up to two VARIATION lines that keep the same grammar construction and change exactly ONE thing about the',
  'sentence, written "VARIATION: <tense|politeness|subject|negation> | <English prompt> | <the Japanese answer>". The English',
  'prompt must contain no Japanese and must make the change clear. Use a different dimension on each line. Skip VARIATION',
  'when no natural variation keeps the construction.',
  'Under each "=== Sentence N ===" header write exactly:',
  '=== Sentence 1 ===',
  'PROMPT: I ate breakfast alone this morning.',
  'SPEAKER: a friend',
  'LISTENER: another friend',
  'REGISTER: casual',
  'SETTING: unknown',
  'HINT: 朝ご飯 | breakfast | breakfast',
  'HINT: 一人で | alone | alone',
  'HINT: 食べた | ate (plain past) | ate',
  'VARIATION: politeness | I ate breakfast alone this morning (polite). | 今朝、一人で朝ご飯を食べました。',
];

export function buildProductionPrompt(sentences: readonly { japanese: string; translation: string }[]): string {
  return [
    'You are preparing sentence-production practice for a Japanese learner from sentences in their study material.',
    '',
    `TASK — ${PRODUCTION_PREP_HEADING}.`,
    ...PRODUCTION_INSTRUCTION_LINES,
    'Reply as plain text in your message — no attachment, no code fence, no files written, and no commentary.',
    '',
    '--- sentences ---',
    ...sentences.map((sentence, index) => `Sentence ${index + 1}: ${sentence.japanese} || ${sentence.translation}`),
    '',
  ].join('\n');
}

const SECTION_RE = /^===\s*Sentence\s+(\d+)\s*===$/;
const FIELD_RE = /^(PROMPT|SPEAKER|LISTENER|REGISTER|SETTING|HINT|VARIATION)\s*[:：]\s*(.*)$/i;
const HAS_JAPANESE = /[぀-ヿ㐀-鿿]/;

function clean(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text && !/^(unknown|n\/a|none|-)$/i.test(text) ? text : undefined;
}

function parseSection(japanese: string, lines: string[]): ProductionPrep | null {
  const fields = new Map<string, string>();
  const rawHints: ProductionHint[] = [];
  const variations: ProductionVariation[] = [];
  for (const raw of lines) {
    const match = FIELD_RE.exec(raw.trim());
    if (!match) continue;
    const key = match[1]!.toUpperCase();
    const value = match[2]!.trim();
    if (key === 'HINT') {
      const [piece, ...rest] = value.split(/\s*[|｜]\s*/);
      const text = piece?.trim() ?? '';
      // A third field, when present, is the English span of the prompt this piece covers.
      const english = rest.length >= 2 ? rest[rest.length - 1]!.trim() : '';
      const meaning = (rest.length >= 2 ? rest.slice(0, -1) : rest).join(' | ').trim();
      // A hint whose text is not in the sentence would reveal something the learner cannot use: drop it.
      if (text && meaning && rawHints.length < MAX_HINTS && japanese.includes(text) && !rawHints.some((h) => h.japanese === text)) {
        rawHints.push({ japanese: text, meaning, ...(english ? { english } : {}) });
      }
    } else if (key === 'VARIATION') {
      const [dimension, text, answer] = value.split(/\s*[|｜]\s*/).map((part) => part.trim());
      const known = VARIATION_DIMENSIONS.find((d) => d === dimension?.toLowerCase());
      // Needs a known dimension, an English prompt with no Japanese, a Japanese answer different from the sentence,
      // and only one variation per dimension.
      if (
        known && text && answer && !HAS_JAPANESE.test(text) && HAS_JAPANESE.test(answer) && answer !== japanese &&
        !variations.some((v) => v.dimension === known) && variations.length < MAX_VARIATIONS
      ) variations.push({ dimension: known, prompt: text, answer });
    } else if (!fields.has(key)) fields.set(key, value);
  }
  const prompt = fields.get('PROMPT')?.trim() ?? '';
  // An English prompt that contains Japanese would give the answer away.
  if (!prompt || HAS_JAPANESE.test(prompt)) return null;
  // An English span must be words of the prompt itself, or the highlight would point at nothing.
  const lowerPrompt = prompt.toLowerCase();
  const hints = rawHints.map(({ english, ...hint }) =>
    english && !HAS_JAPANESE.test(english) && lowerPrompt.includes(english.toLowerCase()) ? { ...hint, english } : hint,
  );
  hints.sort((a, b) => japanese.indexOf(a.japanese) - japanese.indexOf(b.japanese));
  return {
    prompt,
    context: {
      speaker: clean(fields.get('SPEAKER')),
      listener: clean(fields.get('LISTENER')),
      register: clean(fields.get('REGISTER')),
      setting: clean(fields.get('SETTING')),
    },
    hints,
    ...(variations.length > 0 ? { variations } : {}),
    version: PRODUCTION_PREP_VERSION,
  };
}

/** One entry per sentence `1..n`: the usable prep, or `null` (section missing or unusable) so it is retried next run. */
export function parseProductionReply(reply: string, sentences: readonly { japanese: string }[]): Array<ProductionPrep | null> {
  const sections = new Map<number, string[]>();
  let current: string[] | null = null;
  for (const raw of reply.split('\n')) {
    const match = SECTION_RE.exec(raw.trim());
    if (match) {
      current = [];
      sections.set(Number(match[1]), current);
    } else current?.push(raw);
  }
  return sentences.map((sentence, index) => {
    const lines = sections.get(index + 1);
    return lines ? parseSection(sentence.japanese, lines) : null;
  });
}
