/**
 * Quick import's single combined prompt: segment + translate (PART 1, required)
 * plus the per-book prompts that otherwise need a separate round trip after
 * import — focus targets and phrase constructions (episode pack), chunk
 * structure, comprehension checks and particle questions. The assistant
 * numbers its own sentences S1..Sn and every later part refers to them by
 * that number; `quickImportExtras.ts` maps the numbers onto the committed
 * sentences. The reply is one `=== PART ===`-delimited text file.
 */
import { TARGET_INSTRUCTIONS, TARGET_SHAPE } from './episodePack';
import { EPISODE_PREPARATION_VERSION } from './episodePreparation';
import { STRUCTURE_LINE_EXAMPLE, buildStructureInstructions } from './episodeStructure';
import { formatWizardTimestamp, type WizardTranscriptSeg } from './miningTranscript';
import { CONSTRUCTION_SHAPE, buildConstructionInstructions } from './phraseConstruction';
import { WALKTHROUGH_SHAPE, buildWalkthroughInstructions } from './contextWalkthrough';
import { GRAMMAR_HEADING, GRAMMAR_INSTRUCTION_LINES } from './grammarLinkReply';
import { PRODUCTION_INSTRUCTION_LINES, PRODUCTION_PREP_HEADING } from './productionPrep';

export interface CombinedPromptOptions {
  targets?: boolean;
  structure?: boolean;
  constructions?: boolean;
  walkthroughs?: boolean;
  comprehension?: boolean;
  particles?: boolean;
  /** Book-page extra only (needs the learner's pattern list); never part of a Quick import prompt. */
  grammar?: boolean;
  /** Book-page extra only: English prompts, situation and hints for sentence-production practice. */
  production?: boolean;
}

export const END_MARKER = '=== END ===';
export const COMBINED_REPLY_FILENAME = 'quick-import-reply.txt';
export const COMBINED_PROMPT_FILENAME = 'quick-import-prompt.txt';

/** Whisper and human caption tracks arrive punctuated; YouTube auto-captions and lyrics don't. */
export function looksPunctuated(segs: readonly { text: string }[]): boolean {
  if (segs.length === 0) return false;
  const punctuated = segs.filter((seg) => /[、。！？!?]/.test(seg.text)).length;
  return punctuated / segs.length >= 0.4;
}

const SENTENCE_RULES_HEAD = [
  'You are helping prepare a Japanese transcript for shadowing practice. The work has',
  'several parts; PART 1 (SENTENCES) is required and the others are optional extras',
  'listed under "PARTS REQUESTED" at the end of the instructions.',
  '',
  '@@INTRO@@',
  '',
  'PART 1 — SENTENCES. Segment the transcript into clean sentences AND translate each one.',
  'For each sentence:',
  '@@PUNCTUATION@@',
  '@@CORRECTIONS@@',
  '- Never drop or add spoken words. In particular, when a clause ends in a connective such as',
  '  が, けど, けれど, から, ので, のに, し or ても, keep that word: do not turn "…始めましたが、今は…"',
  '  into "…始めました。今は…". Prefer keeping such a clause joined to the one after it (within the',
  '  length limit below); if you must split there, end the first line with the connective, e.g. 始めましたが。',
  '- Begin the line with the [m:ss] timestamp of the fragment where that sentence starts.',
  '- Keep lines short enough to shadow: merge at most 2-3 source fragments into one line.',
  '  Never combine a long run of fragments into one paragraph-length sentence, even if the',
  '  original speech runs on without a clear break — split it at a natural pause instead.',
  '- After the Japanese, add " || " followed by a natural, idiomatic English translation of',
  '  that sentence only. Translate faithfully — do not paraphrase away nuance, and do not add',
  '  explanation or notes.',
  '- One sentence per line, formatted exactly as: [m:ss] 日本語文。 || English translation',
  '',
  'Count your sentences S1, S2, S3… in the order they appear in PART 1 — but do NOT write the S-number on the PART 1 lines',
  '(each line starts with the [m:ss] timestamp). Every later part refers to sentences ONLY by these counts (S4, or',
  '"Sentence 4"), never by timestamp.',
];

const PUNCTUATION_LINES = {
  unpunctuated: {
    intro: [
      'Below the instructions are timed fragments from automatic transcription. They often break',
      'mid-sentence and may lack punctuation or contain small recognition errors.',
    ],
    rule: ['- Add sentence-final punctuation (。！？) where it belongs.'],
  },
  punctuated: {
    intro: [
      'Below the instructions are timed fragments from automatic transcription. They often break',
      'mid-sentence and may contain small recognition errors. They already carry the transcriber\'s',
      'punctuation (、 。 ？), which follows how the speaker actually phrased things.',
    ],
    rule: [
      '- Keep the transcriber\'s punctuation and wording wherever they are right: do not replace a 、 with 。 and',
      '  do not delete words that come before it. Add 。！？ only where a sentence ends and none is present.',
    ],
  },
};

/** The PART 1 rules; punctuation wording depends on the track, correction wording on whether a fix pass already ran. */
function sentenceRules(punctuated: boolean, precorrected = false): string[] {
  const lines = PUNCTUATION_LINES[punctuated ? 'punctuated' : 'unpunctuated'];
  const corrections = precorrected
    ? [
        '- Recognition errors have already been found, fixed and logged; treat the wording as final:',
        '  copy words exactly — do not re-spell, substitute or "improve" any of them.',
      ]
    : ['- Fix obvious mis-recognitions, but keep the Japanese wording faithful — do not paraphrase it.'];
  return SENTENCE_RULES_HEAD.flatMap((line) =>
    line === '@@INTRO@@'
      ? lines.intro
      : line === '@@PUNCTUATION@@'
        ? lines.rule
        : line === '@@CORRECTIONS@@'
          ? corrections
          : [line],
  );
}

function withDefaults(options: CombinedPromptOptions): Required<CombinedPromptOptions> {
  return {
    targets: options.targets ?? true,
    structure: options.structure ?? true,
    constructions: options.constructions ?? false,
    walkthroughs: options.walkthroughs ?? true,
    comprehension: options.comprehension ?? false,
    particles: options.particles ?? false,
    grammar: options.grammar ?? false,
    production: options.production ?? false,
  };
}

function extraBlocks(opts: Required<CombinedPromptOptions>): { heading: string; lines: string[] }[] {
  const blocks: { heading: string; lines: string[] }[] = [];
  if (opts.targets || opts.constructions || opts.walkthroughs) {
    const shape: Record<string, unknown> = { version: EPISODE_PREPARATION_VERSION };
    const lines: string[] = [];
    if (opts.targets) {
      const targetShape: Record<string, unknown> = { ...TARGET_SHAPE };
      delete targetShape.ref;
      shape.targets = [targetShape];
      lines.push(
        ...TARGET_INSTRUCTIONS,
        'Omit "ref" on every target. Each occurrence "sentence" is an S-number from PART 1 and its "text" is an exact substring of that sentence.',
        '',
      );
    }
    if (opts.constructions) {
      shape.constructions = CONSTRUCTION_SHAPE;
      lines.push(
        ...buildConstructionInstructions(),
        'Every construction "text" must be copied exactly from the sentence it names; omit a sentence that has nothing worth explaining.',
        '',
      );
    }
    if (opts.walkthroughs) {
      shape.walkthroughs = WALKTHROUGH_SHAPE;
      lines.push(
        ...buildWalkthroughInstructions(),
        'You have the whole transcript above, so use the sentences around each one as its context. Every walkthrough "text" and "to" must be copied',
        'exactly from the sentence it names. Cover every sentence from PART 1 (a very short filler like はい may have a single step).',
        '',
      );
    }
    lines.push(
      'Write ONLY this JSON (plain straight quotes), using S-numbers from PART 1 as the sentence keys:',
      JSON.stringify(shape, null, 2),
    );
    blocks.push({ heading: 'EPISODE PACK', lines });
  }
  if (opts.structure) {
    blocks.push({
      heading: 'STRUCTURE',
      lines: [
        ...buildStructureInstructions(),
        'Cover every sentence from PART 1. One chunk per line, in this exact form: S-number | chunk text | role | short English gloss',
        'Example:',
        STRUCTURE_LINE_EXAMPLE,
      ],
    });
  }
  if (opts.comprehension) {
    blocks.push({
      heading: 'COMPREHENSION',
      lines: [
        'For each sentence, write a reading-comprehension check. First translate the sentence *in isolation* (as if you had not',
        'seen the sentences before it) and note any ambiguity a cold reading would leave unresolved (dropped subject/pronoun',
        'referent, tense/aspect, register). Then translate it *using the preceding sentences* to resolve that ambiguity.',
        'Produce exactly 4 English options for "which sentence best represents the target sentence, in context": one correct',
        '(the in-context translation) and three plausible near-miss mistranslations a cold reading could produce.',
        'Write one block per sentence under its "=== Sentence N ===" header (N = the S-number): the 4 options, numbered 1-4, the',
        'correct one marked by a leading asterisk, then one line "READING: <the whole target sentence in hiragana>". Read it the',
        'way it is naturally said in context (kanji become their contextual reading, numerals and counters are spelled as',
        'pronounced; kana and punctuation stay as written). It is checked against the app\'s own readings, so copy the reading you',
        'would actually say rather than guessing:',
        '=== Sentence 1 ===',
        '1. Some incorrect option',
        '*2. The correct, in-context option',
        '3. Some incorrect option',
        '4. Some incorrect option',
        'READING: このまえ、えきにいった。',
        '+ A wrong meaning that swaps the key content word',
        '+ A wrong meaning that swaps the key content word',
        '- A wrong meaning with a grammar misunderstanding',
        'After the READING line add MORE wrong meanings (a bank the app rotates through). The learner can often guess a sentence\'s',
        'topic from the preceding sentences, so a wrong meaning must be wrong because of the Japanese sentence itself, never because',
        'the context rules it out, and must not keep the topic as a tell. Write 5-6 KEY-WORD SWAPS, each on a line starting with "+ ":',
        'a wrong meaning that swaps the key content word(s) (the noun, verb or adjective carrying the sentence; e.g. for a sentence',
        'about 趣味, wrong meanings about travel, work, food or the weekend) for a different word that would fit just as well, so the',
        'learner must know the Japanese word to answer. Then write 2-3 more lines starting with "- ": wrong meanings built on one',
        'specific grammar misunderstanding (actor/object reversal, negation, tense, wanting vs. being able). Every wrong meaning must',
        'be similar in length and style to the correct one and clearly different from it and from each other. Fewer is fine if you',
        'cannot think of good ones; never pad with obvious nonsense. Every wrong meaning must be something a real speaker could',
        'sensibly say: no impossible or inanimate subjects (e.g. "hobbies want to talk about me"); reverse who does what only when',
        'both parties could plausibly do it.',
      ],
    });
  }
  if (opts.particles) {
    blocks.push({
      heading: 'PARTICLES',
      lines: [
        'For each sentence pick the chunks that end in a CASE particle (に で と へ を が から まで より) whose role is worth a',
        'question. Do NOT ask about the topic/contrast markers は and も (e.g. 将来は, 私は, ときも) or time clauses such as',
        '〜ときは — their role is just "this is the topic/also" and makes a weak question. Also skip trivially obvious roles,',
        'quotative と, listed items (や/と between nouns) and particles inside fixed expressions. Ask only when the question has',
        'exactly ONE defensible answer given the sentence and its English meaning; if you would have to stretch to write three',
        'wrong options, skip that chunk. Prefer a sentence with 0 questions over a forced one.',
        'Ask about the',
        "role of that phrase IN THIS SENTENCE, in plain English using the sentence's own words (e.g. \"What role does the bin",
        "play in putting it in?\"), not \"what does に mean?\". Give exactly 4 concrete readings phrased with the sentence's own",
        'nouns and verb; one correct, three plausible-but-wrong for this sentence. No grammar-category labels.',
        'Under each "=== Sentence N ===" header write blocks exactly like this (correct option starts with "*"):',
        '=== Sentence 1 ===',
        'CHUNK: ゴミ箱に',
        'Q: What role does the bin play in putting it in?',
        '1. the bin is where it happens',
        '*2. the bin is where the thing ends up',
        '3. the bin is who receives it',
        '4. the bin is what it is compared to',
        opts.structure
          ? "CHUNK must be copied exactly from that sentence's chunks in your STRUCTURE part."
          : 'CHUNK must be copied exactly from the sentence and end with the particle.',
        'If a sentence has nothing worth asking, write only "NONE" under its header.',
      ],
    });
  }
  if (opts.grammar) blocks.push({ heading: GRAMMAR_HEADING, lines: GRAMMAR_INSTRUCTION_LINES });
  if (opts.production) blocks.push({ heading: PRODUCTION_PREP_HEADING, lines: PRODUCTION_INSTRUCTION_LINES });
  return blocks;
}

export type ExtraKind = keyof CombinedPromptOptions;

/** The instruction block for a single extra, as used inside the combined prompt. */
export function singleExtraBlock(kind: ExtraKind): { heading: string; lines: string[] } {
  const only: Required<CombinedPromptOptions> = {
    targets: false,
    structure: false,
    constructions: false,
    walkthroughs: false,
    comprehension: false,
    particles: false,
    grammar: false,
    production: false,
    [kind]: true,
  };
  return extraBlocks(only)[0]!;
}

export function formatCombinedPromptForAI(
  segs: WizardTranscriptSeg[],
  options: CombinedPromptOptions = {},
  /** `inline`: the reply is read from the assistant's message by a program, so don't ask for an attachment; `note` is shown just above the transcript; `precorrected`: a logged fix pass already ran, so PART 1 copies wording verbatim. */
  mode: { inline?: boolean; note?: string; precorrected?: boolean } = {},
): string {
  const blocks = extraBlocks(withDefaults(options));
  const headings = ['SENTENCES', ...blocks.map((block) => block.heading)];
  const body = segs.map((seg) => `[${formatWizardTimestamp(seg.startMs)}] ${seg.text.trim()}`).join('\n');
  const out: string[] = [...sentenceRules(looksPunctuated(segs), mode.precorrected === true)];
  blocks.forEach((block, index) => {
    out.push('', `PART ${index + 2} — ${block.heading}.`, ...block.lines);
  });
  out.push(
    '',
    `PARTS REQUESTED: ${headings.join(', ')}.`,
    '',
    'OUTPUT FORMAT. Put everything in ONE plain-text file and nothing else. Separate the parts with these exact header lines,',
    'each on its own line, in this order:',
    ...headings.map((heading) => `=== ${heading} ===`),
    `and finish the file with a last line reading exactly: ${END_MARKER}`,
    ...(mode.inline
      ? [
          'Reply with the whole file as plain text in your message — no attachment, no code fence, no files written, and no',
          'commentary before, between or after the parts.',
        ]
      : [
          `If you can create files, generate that file as a downloadable attachment named ${COMBINED_REPLY_FILENAME} and give me the`,
          'download link — do not paste its contents into the chat. If you cannot create files, reply with the whole thing in one',
          'plain code block instead. No commentary before, between or after the parts.',
        ]),
    ...(mode.note ? ['', mode.note] : []),
    '',
    '--- transcript ---',
    body,
    '',
  );
  return out.join('\n');
}

export interface CombinedReplySections {
  sentences: string;
  pack: string;
  structure: string;
  comprehension: string;
  particles: string;
  /** Book-page grammar extra only: never present in a Quick import reply. */
  grammar?: string;
  /** Book-page production-prep extra only. */
  production?: string;
}

type ImportReplyKey = Exclude<keyof CombinedReplySections, 'grammar' | 'production'>;

const SECTION_HEADER_RE =
  /^={2,}\s*(SENTENCES|EPISODE PACK|STRUCTURE|COMPREHENSION|PARTICLES|END)\s*={2,}$/i;
const SECTION_KEYS: Record<string, ImportReplyKey> = {
  SENTENCES: 'sentences',
  'EPISODE PACK': 'pack',
  STRUCTURE: 'structure',
  COMPREHENSION: 'comprehension',
  PARTICLES: 'particles',
};

/**
 * Split a reply on its `=== PART ===` headers. A reply with no recognised
 * header is treated as bare `[m:ss] japanese || english` lines, so replies in
 * the older single-part format still import.
 */
export function splitCombinedReply(reply: string): CombinedReplySections {
  const buffers: Record<ImportReplyKey, string[]> = {
    sentences: [],
    pack: [],
    structure: [],
    comprehension: [],
    particles: [],
  };
  let current: ImportReplyKey | null = null;
  let sawHeader = false;
  for (const rawLine of reply.replace(/^﻿/, '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const match = SECTION_HEADER_RE.exec(trimmed);
    if (match) {
      current = SECTION_KEYS[match[1]!.toUpperCase()] ?? null;
      sawHeader = true;
      continue;
    }
    if (/^```/.test(trimmed)) continue;
    if (current) buffers[current].push(rawLine);
  }
  if (!sawHeader) {
    return { sentences: reply, pack: '', structure: '', comprehension: '', particles: '' };
  }
  return {
    sentences: buffers.sentences.join('\n').trim(),
    pack: buffers.pack.join('\n').trim(),
    structure: buffers.structure.join('\n').trim(),
    comprehension: buffers.comprehension.join('\n').trim(),
    particles: buffers.particles.join('\n').trim(),
  };
}

/** Rewrite every `S<n>` handle through `map`; unmapped numbers become `S0`, which the downstream parsers reject. */
export function remapSentenceHandles(text: string, map: ReadonlyMap<number, number>): string {
  return text.replace(/\bS(\d+)\b/g, (_whole, digits: string) => `S${map.get(Number(digits)) ?? 0}`);
}

const EXTRA_SECTION_KEYS: Record<string, ImportReplyKey> = {
  'EPISODE PACK': 'pack',
  STRUCTURE: 'structure',
  COMPREHENSION: 'comprehension',
  PARTICLES: 'particles',
};

function formatMinSec(ms: number): string {
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** The extra section headings a prompt built with `options` asks the assistant for (SENTENCES excluded). */
export function requestedExtraHeadings(options: CombinedPromptOptions = {}): string[] {
  return extraBlocks(withDefaults(options)).map((block) => block.heading);
}

const CONNECTIVE_TAIL_RE = /(?:けれども|けれど|けど|ですが|ますが|でしたが|ましたが|が|から|ので|のに|ても|し)$/;
const COMPARE_STRIP_RE = /[\s。、．，！？!?「」『』（）()･・…]/g;

/**
 * Transcript fragments that end a clause with a connective (…ましたが、) whose
 * last few characters appear nowhere in the assistant's sentences. The
 * assistant adds sentence-final punctuation when it splits, and has been seen
 * turning "…始めましたが、今は…" into "…始めました。今は…" (Episode #24, 2026-10).
 * A substring test on the whole reply, not an alignment: it only fires when
 * the tail is gone entirely, so a legitimately reworded fragment elsewhere
 * can't hide a drop, but a fixed mis-recognition in the tail can raise a
 * false alarm — hence a warning, not an edit.
 */
export function findDroppedConnectives(
  transcript: { startMs: number; text?: string }[],
  rows: { japanese: string }[],
): { startMs: number; tail: string }[] {
  const joined = rows.map((row) => row.japanese).join('').replace(COMPARE_STRIP_RE, '');
  const dropped: { startMs: number; tail: string }[] = [];
  for (const seg of transcript) {
    const text = (seg.text ?? '').replace(COMPARE_STRIP_RE, '');
    if (text.length < 4 || !CONNECTIVE_TAIL_RE.test(text)) continue;
    const tail = text.slice(-4);
    if (!joined.includes(tail)) dropped.push({ startMs: seg.startMs, tail });
  }
  return dropped;
}

/**
 * Signs a pasted reply was cut off or is incomplete: it stops well before the
 * transcript ends, skips a stretch of it, ends on an implausibly long final
 * clip, lacks a ticked extra's section, or lacks the closing END marker.
 * Warnings only — a partial reply is still importable.
 */
export function checkCombinedReply(input: {
  reply: string;
  sections: CombinedReplySections;
  rows: { startMs: number; endMs: number; japanese: string }[];
  transcript: { startMs: number; endMs: number; text?: string }[];
  options?: CombinedPromptOptions;
  /** Leave out the dropped-connective warning (the assistant run defers it to the review stage). */
  skipConnectiveCheck?: boolean;
}): string[] {
  const { reply, sections, rows, transcript } = input;
  const warnings: string[] = [];
  const lastSeg = transcript.at(-1);
  const lastRow = rows.at(-1);
  let coverageGap = false;
  if (lastSeg && lastRow) {
    const total = lastSeg.endMs - (transcript[0]?.startMs ?? 0);
    const missingMs = lastSeg.startMs - lastRow.startMs;
    if (missingMs > Math.max(20_000, total * 0.05)) {
      coverageGap = true;
      warnings.push(
        `The reply stops at ${formatMinSec(lastRow.startMs)} but the transcript runs to ${formatMinSec(lastSeg.startMs)} — it was probably cut off. The last sentence's clip stretches over the missing audio.`,
      );
    }
  }
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1]!;
    const b = rows[i]!;
    if (b.startMs - a.startMs <= 45_000) continue;
    const aText = a.japanese.replace(COMPARE_STRIP_RE, '');
    // A sentence that already contains the in-between line's opening is one
    // sentence spanning a long pause (Episode #105: 推し活の例としては、…28s of
    // silence…誕生日を祝ったり…), not a drop; splitting it would break the clause.
    const unaccounted = (seg: { startMs: number; text?: string }) => {
      if (seg.startMs <= a.startMs + 15_000 || seg.startMs >= b.startMs - 15_000) return false;
      const head = (seg.text ?? '').replace(COMPARE_STRIP_RE, '').slice(0, 5);
      return head.length < 3 || !aText.includes(head);
    };
    if (transcript.some(unaccounted)) {
      warnings.push(
        `No sentences between ${formatMinSec(a.startMs)} and ${formatMinSec(b.startMs)}, though the transcript has speech there — it was dropped, or joined into one very long sentence.`,
      );
      break;
    }
  }
  if (lastRow && !coverageGap) {
    const seconds = (lastRow.endMs - lastRow.startMs) / 1000;
    if (seconds > 20 && lastRow.japanese.length / seconds < 2) {
      warnings.push(
        `The last sentence's clip is ${Math.round(seconds)}s long for ${lastRow.japanese.length} characters — check its end time.`,
      );
    }
  }
  const dropped = input.skipConnectiveCheck ? [] : findDroppedConnectives(transcript, rows);
  if (dropped.length > 0) {
    const shown = dropped.slice(0, 5).map((d) => `${formatMinSec(d.startMs)} …${d.tail}`);
    warnings.push(
      `${dropped.length} spot${dropped.length === 1 ? '' : 's'} where the transcript ends a clause with a connective (が, けど, から…) that the sentences don't contain — the assistant may have dropped it: ${shown.join('; ')}${dropped.length > shown.length ? '; …' : ''}. Check those sentence endings against the audio.`,
    );
  }
  const missing = requestedExtraHeadings(input.options).filter((heading) => {
    const key = EXTRA_SECTION_KEYS[heading];
    return key ? !sections[key].trim() : false;
  });
  if (missing.length > 0) {
    warnings.push(
      `Missing ${missing.join(', ')} from the reply (you ticked ${missing.length === 1 ? 'it' : 'them'}) — ${missing.length === 1 ? 'it' : 'they'} won't be saved. Untick some extras and re-run if the reply was cut off.`,
    );
  }
  if (!reply.split(/\r?\n/).some((line) => /^={2,}\s*END\s*={2,}$/i.test(line.trim()))) {
    warnings.push(`The reply doesn't end with the ${END_MARKER} marker the prompt asks for — it may have been cut off.`);
  }
  return warnings;
}
