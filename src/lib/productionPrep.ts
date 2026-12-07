// Book-assistant "production prep" extra: for each sentence, an English prompt the learner translates back into
// Japanese, the situation it is said in, and the Japanese pieces (with glosses) that a hint ladder can reveal.
// Kept free of database imports so the box-side assist run can use it.

export interface ProductionHint {
  /** Exact text from the sentence. */
  japanese: string;
  /** What this piece means in English, short. */
  meaning: string;
}

export interface ProductionPrep {
  /** Natural English for the learner to put into Japanese. */
  prompt: string;
  /** Who says it to whom, and how formal: fed to the judge as its context. */
  context: { speaker?: string; listener?: string; register?: string; setting?: string };
  /** Pieces in sentence order, each revealable as a hint. */
  hints: ProductionHint[];
  version: number;
}

export const PRODUCTION_PREP_VERSION = 1;
export const PRODUCTION_PREP_HEADING = 'PRODUCTION';

export const PRODUCTION_INSTRUCTION_LINES: string[] = [
  'For each sentence write what a learner needs to translate it from English back into Japanese from memory.',
  'PROMPT is natural English that carries the meaning and tone of the sentence (not a word-for-word gloss). Keep what the',
  'learner must express (who does what, tense, politeness, nuance) and drop nothing that changes the meaning. Do not',
  'include any Japanese in the PROMPT.',
  'SPEAKER, LISTENER and REGISTER say who is talking to whom and how formally (e.g. casual, polite, honorific, blunt, written);',
  'SETTING is optional, one short line of situation. Use "unknown" when the sentence and its neighbours do not show it;',
  'never invent a relationship.',
  'Then list HINT lines, in sentence order, one per piece a learner could be missing: content words and any grammar',
  'construction, written "HINT: <exact text from the sentence> | <short English meaning>". Copy the text EXACTLY from the',
  'sentence. Skip trivial particles and です/ます. 2-6 hints per sentence.',
  'Under each "=== Sentence N ===" header write exactly:',
  '=== Sentence 1 ===',
  'PROMPT: I ate breakfast alone this morning.',
  'SPEAKER: a friend',
  'LISTENER: another friend',
  'REGISTER: casual',
  'SETTING: unknown',
  'HINT: 朝ご飯 | breakfast',
  'HINT: 一人で | alone',
  'HINT: 食べた | ate (plain past)',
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
const FIELD_RE = /^(PROMPT|SPEAKER|LISTENER|REGISTER|SETTING|HINT)\s*[:：]\s*(.*)$/i;
const HAS_JAPANESE = /[぀-ヿ㐀-鿿]/;

function clean(value: string | undefined): string | undefined {
  const text = value?.trim();
  return text && !/^(unknown|n\/a|none|-)$/i.test(text) ? text : undefined;
}

function parseSection(japanese: string, lines: string[]): ProductionPrep | null {
  const fields = new Map<string, string>();
  const hints: ProductionHint[] = [];
  for (const raw of lines) {
    const match = FIELD_RE.exec(raw.trim());
    if (!match) continue;
    const key = match[1]!.toUpperCase();
    const value = match[2]!.trim();
    if (key === 'HINT') {
      const [piece, ...rest] = value.split(/\s*[|｜]\s*/);
      const text = piece?.trim() ?? '';
      const meaning = rest.join(' | ').trim();
      // A hint whose text is not in the sentence would reveal something the learner cannot use: drop it.
      if (text && meaning && japanese.includes(text) && !hints.some((h) => h.japanese === text)) hints.push({ japanese: text, meaning });
    } else if (!fields.has(key)) fields.set(key, value);
  }
  const prompt = fields.get('PROMPT')?.trim() ?? '';
  // An English prompt that contains Japanese would give the answer away.
  if (!prompt || HAS_JAPANESE.test(prompt)) return null;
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
