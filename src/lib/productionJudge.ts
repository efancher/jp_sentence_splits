/**
 * Judge for the sentence-production check (English prompt -> the learner writes
 * Japanese; see docs/ROADMAP.md "Sentence-production check"). Pure helpers only:
 * prompt builders, reply parsers and the calibration scoring used by
 * `scripts/production-judge-eval.ts`. Nothing here calls a model or writes data.
 *
 * Two separate calls, deliberately:
 *   Stage A sees ONLY the learner's Japanese (never the English), so ambiguous
 *   Japanese is not bent toward the expected answer.
 *   Stage B gets the English, the context, a reference sentence and Stage A's
 *   analysis, and returns one of four verdicts.
 * The verdict is feedback. It never grades FSRS, promotes or demotes a sentence's
 * rung, or picks the learner's self-rating. The learner's submission is passed
 * through verbatim (JSON-quoted), never normalised.
 */

/** Bump when a prompt or schema changes meaning; stored with attempts so old verdicts stay interpretable. */
export const PRODUCTION_JUDGE_VERSION = 5;

export const JUDGE_VERDICTS = ['wrong', 'understandable_but_unnatural', 'valid_different_nuance', 'fine'] as const;
export type JudgeVerdict = (typeof JUDGE_VERDICTS)[number];

export interface ProductionContext {
  speaker?: string;
  listener?: string;
  /** e.g. "casual polite (です/ます)", "casual with a friend". */
  register?: string;
  /** Anything else that settles ambiguity: direction of motion, what was just said. */
  note?: string;
}

export interface StageAReply {
  interpretedMeaning: string;
  literalGloss: string;
  grammar: { construction: string; explanation: string }[];
  vocabulary: { word: string; reading: string; meaning: string; usage: 'correct' | 'questionable' | 'incorrect' }[];
  issues: {
    type: 'grammar' | 'particle' | 'vocabulary' | 'word_order' | 'register' | 'naturalness';
    severity: 'minor' | 'moderate' | 'major';
    original: string;
    explanation: string;
    suggestedCorrection: string | null;
  }[];
  naturalness: 'natural' | 'slightly_unnatural' | 'unnatural' | 'uncertain';
  ambiguities: string[];
  confidence: number;
}

export interface StageBReply {
  /** The model's own comparison of the interpreted meaning with the English. */
  comparison: string;
  verdict: JudgeVerdict;
  meaningMatch: 'full' | 'partial' | 'poor';
  grammarAssessment: 'correct' | 'minor_errors' | 'major_errors';
  naturalnessAssessment: 'natural' | 'acceptable' | 'unnatural';
  targetGrammarAssessment: 'correct' | 'incorrect' | 'not_used' | 'not_applicable';
  positiveFeedback: string[];
  issues: { category: 'meaning' | 'grammar' | 'vocabulary' | 'naturalness' | 'register'; original: string; explanation: string }[];
  minimalCorrection: string | null;
  correctionExplanation: string | null;
  confidence: number;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; problem: string };

const STAGE_A_SCHEMA = `{
  "interpreted_meaning": "string",
  "literal_gloss": "string",
  "grammar": [{"construction": "string", "explanation": "string"}],
  "vocabulary": [{"word": "string", "reading": "string", "meaning": "string", "usage_assessment": "correct | questionable | incorrect"}],
  "issues": [{"type": "grammar | particle | vocabulary | word_order | register | naturalness", "severity": "minor | moderate | major", "original": "string", "explanation": "string", "suggested_correction": "string or null"}],
  "naturalness": "natural | slightly_unnatural | unnatural | uncertain",
  "ambiguities": ["string"],
  "confidence": 0.0
}`;

const STAGE_B_SCHEMA = `{
  "comparison": "one or two sentences: compare the analysis's interpreted_meaning with the English point by point (affirmative vs negative, tense, who does what to whom, quantity, time, place); name only real differences, or say there are none",
  "verdict": "wrong | understandable_but_unnatural | valid_different_nuance | fine",
  "meaning_match": "full | partial | poor",
  "grammar_assessment": "correct | minor_errors | major_errors",
  "naturalness_assessment": "natural | acceptable | unnatural",
  "target_grammar_assessment": "correct | incorrect | not_used | not_applicable",
  "positive_feedback": ["string"],
  "issues": [{"category": "meaning | grammar | vocabulary | naturalness | register", "original": "string", "explanation": "string"}],
  "minimal_correction": "string or null",
  "correction_explanation": "string or null",
  "confidence": 0.0
}`;

export function buildStageAPrompt(answer: string): string {
  return `You are a Japanese language analysis assistant.
Your task is to analyze a Japanese sentence written by a language learner.

You must analyze ONLY what the Japanese sentence actually expresses.
You will NOT receive the intended English meaning.
Do not assume the learner intended to say something specific.
Do not silently correct mistakes.
Do not judge whether the sentence answers a particular translation prompt.

Analyze:
1. The meaning a native speaker would most likely understand.
2. The grammatical constructions used.
3. Vocabulary and word usage.
4. Grammatical errors, including particles, conjugations and word order.
5. Naturalness and register.
6. Ambiguities that prevent a confident interpretation.

Japanese-specific rules:
- Dropped subjects and objects are normal. Do not identify their omission as an error.
- Topic and subject markers are not interchangeable, but their interpretation depends on context.
- Distinguish grammatical errors from unnatural but understandable expressions.
- Distinguish particle errors that change meaning from those that merely sound unnatural.
- Do not penalize alternative grammatical constructions.
- Do not invent a correction when the original is already acceptable.
- If uncertain, say so (lower "confidence", fill "ambiguities") rather than inventing an interpretation.

The learner's sentence, as a JSON string (analyze it exactly as written):
${JSON.stringify(answer)}

Reply with ONE JSON object and nothing else (no code fence, no commentary), exactly this shape:
${STAGE_A_SCHEMA}`;
}

export interface StageBInput {
  english: string;
  context?: ProductionContext;
  reference: string;
  /** The grammar pattern the exercise practises, if any. */
  targetGrammar?: string;
  answer: string;
  stageA: StageAReply;
}

function contextLines(context: ProductionContext | undefined): string {
  if (!context) return '(none given)';
  const rows = [
    context.speaker && `Speaker: ${context.speaker}`,
    context.listener && `Listener: ${context.listener}`,
    context.register && `Register: ${context.register}`,
    context.note && `Note: ${context.note}`,
  ].filter(Boolean);
  return rows.length ? rows.join('\n') : '(none given)';
}

export function buildStageBPrompt(input: StageBInput): string {
  return `You are evaluating a Japanese learner's English-to-Japanese translation.
Your task is to decide whether the learner's Japanese successfully communicates the intended English meaning.

You receive an independent analysis of the learner's Japanese (made without seeing the English).
Use it as evidence, not as unquestionable truth.

CRITICAL RULES:
1. The reference Japanese is an example, NOT a required answer.
2. Never reject a translation merely because it uses different vocabulary, word order, particles or grammatical constructions.
3. Japanese often omits subjects and objects when context makes them clear. Do not require explicit pronouns.
4. Distinguish grammatical errors from meaning errors.
5. Distinguish unnatural phrasing from incorrect meaning.
6. A valid alternative construction must be accepted even if it does not use the target grammar.
7. If a target grammar is given, evaluate it separately in "target_grammar_assessment"; not using it never makes the translation wrong.
8. Do not infer errors from differences that are legitimate Japanese usage.
9. If the sentence is ambiguous, explain the ambiguity rather than rejecting it.
10. Do not claim native-speaker certainty when your confidence is limited.
11. Use the context (speaker, listener, register, notes) to judge register and direction words.
12. A register or politeness mismatch alone (too casual, too curt, too stiff) is never "wrong" when the meaning is intact: use understandable_but_unnatural.
13. Before deciding, fill "comparison" first. List only REAL differences in polarity (affirmative vs negative), tense, participants (who did what to whom), quantity, time or place. Things Japanese normally leaves implicit or expresses differently (subject pronouns, articles, plural marking, politeness level when no register is given) are NOT differences. Any real difference means meaning_match is not "full" and the verdict cannot be "fine"; reversed polarity or reversed roles is "wrong". If there is no real difference, do not invent one.
14. Only when the English explicitly states a nuance word ("accidentally", "already", "almost", "only", a stated reason or degree) and the Japanese drops it, the verdict cannot be "fine": use valid_different_nuance when natural, otherwise understandable_but_unnatural. A correct answer that merely differs in wording from the reference is still "fine".

Verdicts (return exactly one):
- wrong: fails to communicate the intended meaning, or has an error serious enough that the meaning is unrecoverable or changed.
- understandable_but_unnatural: the meaning is recoverable, but the Japanese is ungrammatical, awkward, English-shaped or in the wrong register.
- valid_different_nuance: grammatical and communicates a valid reading, but differs meaningfully in nuance or content from the English (adds, drops or shifts something).
- fine: naturally and accurately communicates the intended meaning.

Give the smallest useful correction ("minimal_correction"); do not rewrite the whole sentence unless necessary. Use null when the answer needs none.

English prompt: ${JSON.stringify(input.english)}
Context:
${contextLines(input.context)}
Reference Japanese (an example only): ${JSON.stringify(input.reference)}
Target grammar: ${input.targetGrammar ? JSON.stringify(input.targetGrammar) : '(none)'}
Learner's Japanese (verbatim): ${JSON.stringify(input.answer)}
Independent analysis of the learner's Japanese:
${JSON.stringify(stageAToWire(input.stageA))}

Reply with ONE JSON object and nothing else (no code fence, no commentary), exactly this shape:
${STAGE_B_SCHEMA}`;
}

/** Stage A as the model wrote it (snake_case), so Stage B reads the shape it was asked for. */
function stageAToWire(a: StageAReply): Record<string, unknown> {
  return {
    interpreted_meaning: a.interpretedMeaning,
    literal_gloss: a.literalGloss,
    grammar: a.grammar,
    vocabulary: a.vocabulary.map((v) => ({
      word: v.word,
      reading: v.reading,
      meaning: v.meaning,
      usage_assessment: v.usage,
    })),
    issues: a.issues.map((i) => ({
      type: i.type,
      severity: i.severity,
      original: i.original,
      explanation: i.explanation,
      suggested_correction: i.suggestedCorrection,
    })),
    naturalness: a.naturalness,
    ambiguities: a.ambiguities,
    confidence: a.confidence,
  };
}

/** Pulls the first balanced JSON object out of a reply, tolerating a code fence or chatter around it. */
export function extractJsonObject(reply: string): unknown | null {
  const start = reply.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < reply.length; index++) {
    const char = reply[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) {
      try {
        return JSON.parse(reply.slice(start, index + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

type Raw = Record<string, unknown>;

function isRecord(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() && value.trim().toLowerCase() !== 'null' ? value : null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function list(value: unknown): Raw[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function confidenceOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

export function parseStageA(reply: string): Parsed<StageAReply> {
  const raw = extractJsonObject(reply);
  if (!isRecord(raw)) return { ok: false, problem: 'no JSON object in reply' };
  const naturalness = oneOf(raw.naturalness, ['natural', 'slightly_unnatural', 'unnatural', 'uncertain'] as const);
  if (!naturalness) return { ok: false, problem: 'naturalness missing or not an allowed value' };
  if (!str(raw.interpreted_meaning).trim()) return { ok: false, problem: 'interpreted_meaning missing' };
  const issues: StageAReply['issues'] = [];
  for (const row of list(raw.issues)) {
    const type = oneOf(row.type, ['grammar', 'particle', 'vocabulary', 'word_order', 'register', 'naturalness'] as const);
    const severity = oneOf(row.severity, ['minor', 'moderate', 'major'] as const);
    if (!type || !severity) continue; // drop a malformed issue, keep the rest
    issues.push({
      type,
      severity,
      original: str(row.original),
      explanation: str(row.explanation),
      suggestedCorrection: strOrNull(row.suggested_correction),
    });
  }
  return {
    ok: true,
    value: {
      interpretedMeaning: str(raw.interpreted_meaning),
      literalGloss: str(raw.literal_gloss),
      grammar: list(raw.grammar).map((row) => ({ construction: str(row.construction), explanation: str(row.explanation) })),
      vocabulary: list(raw.vocabulary).map((row) => ({
        word: str(row.word),
        reading: str(row.reading),
        meaning: str(row.meaning),
        usage: oneOf(row.usage_assessment, ['correct', 'questionable', 'incorrect'] as const) ?? 'questionable',
      })),
      issues,
      naturalness,
      ambiguities: strings(raw.ambiguities),
      confidence: confidenceOf(raw.confidence),
    },
  };
}

export function parseStageB(reply: string): Parsed<StageBReply> {
  const raw = extractJsonObject(reply);
  if (!isRecord(raw)) return { ok: false, problem: 'no JSON object in reply' };
  const verdict = oneOf(raw.verdict, JUDGE_VERDICTS);
  if (!verdict) return { ok: false, problem: `verdict missing or not one of ${JUDGE_VERDICTS.join(', ')}` };
  const meaningMatch = oneOf(raw.meaning_match, ['full', 'partial', 'poor'] as const);
  const grammarAssessment = oneOf(raw.grammar_assessment, ['correct', 'minor_errors', 'major_errors'] as const);
  const naturalnessAssessment = oneOf(raw.naturalness_assessment, ['natural', 'acceptable', 'unnatural'] as const);
  const targetGrammarAssessment =
    oneOf(raw.target_grammar_assessment, ['correct', 'incorrect', 'not_used', 'not_applicable'] as const) ?? 'not_applicable';
  if (!meaningMatch || !grammarAssessment || !naturalnessAssessment) {
    return { ok: false, problem: 'meaning_match / grammar_assessment / naturalness_assessment missing or invalid' };
  }
  const issues: StageBReply['issues'] = [];
  for (const row of list(raw.issues)) {
    const category = oneOf(row.category, ['meaning', 'grammar', 'vocabulary', 'naturalness', 'register'] as const);
    if (category) issues.push({ category, original: str(row.original), explanation: str(row.explanation) });
  }
  const value: StageBReply = {
    comparison: str(raw.comparison),
    verdict,
    meaningMatch,
    grammarAssessment,
    naturalnessAssessment,
    targetGrammarAssessment,
    positiveFeedback: strings(raw.positive_feedback),
    issues,
    minimalCorrection: strOrNull(raw.minimal_correction),
    correctionExplanation: strOrNull(raw.correction_explanation),
    confidence: confidenceOf(raw.confidence),
  };
  const inconsistency = verdictInconsistency(value);
  return inconsistency ? { ok: false, problem: inconsistency } : { ok: true, value };
}

/** A verdict that contradicts its own sub-assessments is a model slip; flag it rather than show it. */
export function verdictInconsistency(reply: StageBReply): string | null {
  if (reply.verdict === 'fine' && (reply.meaningMatch !== 'full' || reply.grammarAssessment === 'major_errors')) {
    return 'verdict "fine" contradicts meaning_match / grammar_assessment';
  }
  if (reply.verdict === 'wrong' && reply.meaningMatch === 'full' && reply.grammarAssessment === 'correct') {
    return 'verdict "wrong" with full meaning match and correct grammar';
  }
  return null;
}

/** Leniency order, most lenient first: used to break a split vote. */
const LENIENCY: JudgeVerdict[] = ['fine', 'valid_different_nuance', 'understandable_but_unnatural', 'wrong'];

/** How a shown verdict was reached. Logged with each judged attempt so noise stays measurable. */
export interface JudgeTelemetry {
  version: number;
  /** One verdict per completed vote, in call order. */
  votes: JudgeVerdict[];
  unanimous: boolean;
  /** No majority: the shown verdict is the median by leniency and the UI should say "not sure". */
  split: boolean;
  /** A `wrong` was softened because the model's own meaning_match was "full". */
  wrongDowngraded: boolean;
}

export interface CombinedJudgement {
  reply: StageBReply;
  telemetry: JudgeTelemetry;
}

/**
 * Combine independent judge runs of one answer: majority verdict, or on a split
 * the median by leniency (an outlier never decides alone), then the guard that a
 * `wrong` with a full meaning match is only unnatural. Pure.
 */
export function combineJudgements(replies: StageBReply[]): CombinedJudgement | null {
  if (!replies.length) return null;
  const votes = replies.map((reply) => reply.verdict);
  const counts = new Map<JudgeVerdict, number>();
  for (const verdict of votes) counts.set(verdict, (counts.get(verdict) ?? 0) + 1);
  const majority = [...counts].find(([, count]) => count > votes.length / 2)?.[0];
  const split = majority === undefined && votes.length > 1;
  const sorted = [...votes].sort((a, b) => LENIENCY.indexOf(a) - LENIENCY.indexOf(b));
  const chosen = majority ?? sorted[Math.floor((sorted.length - 1) / 2)]!;
  const source = replies.filter((reply) => reply.verdict === chosen).sort((a, b) => b.confidence - a.confidence)[0]!;
  const wrongDowngraded = chosen === 'wrong' && source.meaningMatch === 'full';
  return {
    reply: wrongDowngraded ? { ...source, verdict: 'understandable_but_unnatural' } : source,
    telemetry: {
      version: PRODUCTION_JUDGE_VERSION,
      votes,
      unanimous: new Set(votes).size === 1,
      split,
      wrongDowngraded,
    },
  };
}

/** A calibration case: what a competent judge may say about one learner answer. */
export interface JudgeCase {
  id: string;
  category: 'correct' | 'alternative' | 'register' | 'grammar_error' | 'meaning_error' | 'english_shaped' | 'target_grammar';
  english: string;
  context?: ProductionContext;
  reference: string;
  targetGrammar?: string;
  answer: string;
  /** Verdicts a careful native-level reviewer would accept for this answer. */
  allowed: JudgeVerdict[];
  /** Only for target-grammar cases. */
  expectedTarget?: StageBReply['targetGrammarAssessment'];
  note?: string;
}

export type CaseOutcome = {
  /** The verdict is in the allowed set (and the target assessment matches, when one is expected). */
  pass: boolean;
  /** An answer that deserved `wrong` or `understandable_but_unnatural` only was accepted as fine / a valid alternative. */
  overAccepted: boolean;
  /** A correct answer (no `wrong` allowed) was rejected as wrong. */
  falseRejected: boolean;
  targetMismatch: boolean;
};

export function scoreCase(testCase: JudgeCase, reply: StageBReply): CaseOutcome {
  const verdictOk = testCase.allowed.includes(reply.verdict);
  const targetMismatch = testCase.expectedTarget !== undefined && reply.targetGrammarAssessment !== testCase.expectedTarget;
  const acceptable = (verdict: JudgeVerdict) => verdict === 'fine' || verdict === 'valid_different_nuance';
  return {
    pass: verdictOk && !targetMismatch,
    overAccepted: acceptable(reply.verdict) && !testCase.allowed.some(acceptable),
    falseRejected: reply.verdict === 'wrong' && !testCase.allowed.includes('wrong'),
    targetMismatch,
  };
}
