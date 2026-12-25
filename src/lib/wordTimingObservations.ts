import type { AlignmentResult, PhoneAlignment, WordAlignment } from '../domain/types';
import { phonesToSoundedMorae, type SoundedMora } from './moraTiming';
import type { TimingObservation } from './timingObservations';

/**
 * Turns raw server-side forced-alignment output (Phase 9, Milestone 2b)
 * into specific, actionable timing feedback — "Your 「っ」 in 「ちょっと」 is
 * much shorter than the reference," not a score (docs/STATUS.md Phase 9,
 * Milestone 3).
 *
 * Deliberately does NOT cross-reference Milestone 1's mora-unit
 * segmentation (`src/lib/mora.ts`, keyed to the sentence's *reading*) —
 * MFA's word tier returns words in their original orthographic form,
 * tokenized by MFA's own tokenizer, which doesn't reliably line up
 * word-for-word with Satori's furigana-word segments. Instead this reads
 * phonetic length directly off the phone tier: MFA marks length with the
 * IPA mark "ː" — a held/geminate consonant (the actual acoustic
 * realization of っ, which has no phone symbol of its own) or a long
 * vowel, distinguishable by a small known vowel-symbol set. No mora
 * alignment, reading, or orthography needed.
 */

// The vowel-phone symbols observed in real japanese_mfa output.
// Anything else is treated as consonant-like (the conservative default —
// gemination is what makes something "shorter/longer than expected", and
// almost everything length-markable that isn't a vowel is a held
// consonant in Japanese).
const VOWEL_PHONE_BASES = new Set(['a', 'i', 'u', 'ɯ', 'e', 'o']);

function isVowelPhoneBase(base: string): boolean {
  return VOWEL_PHONE_BASES.has(base);
}

export interface LongPhone {
  phone: PhoneAlignment;
  kind: 'vowel' | 'consonant';
}

export function findLongPhones(word: WordAlignment): LongPhone[] {
  const long: LongPhone[] = [];
  for (const phone of word.phones) {
    if (!phone.text.endsWith('ː')) continue;
    const base = phone.text.slice(0, -1);
    long.push({ phone, kind: isVowelPhoneBase(base) ? 'vowel' : 'consonant' });
  }
  return long;
}

function isSilence(word: WordAlignment): boolean {
  return !word.text || word.text === '<eps>';
}

// MFA emits this literal token when a word falls outside its pronunciation
// dictionary (common for casual contractions like 足んねえ). Timing is still
// valid for that word, but showing the raw token in a message reads as
// garbled Japanese — same "flagged placeholder" treatment SyncedShadowText
// uses for its karaoke transcript.
const ALIGNER_UNKNOWN_TOKEN = '<unk>';

export function displayWordText(text: string): string {
  return text === ALIGNER_UNKNOWN_TOKEN ? '?' : text;
}

export function pairWords(
  reference: WordAlignment[],
  learner: WordAlignment[],
): Array<[WordAlignment, WordAlignment]> {
  const refWords = reference.filter((word) => !isSilence(word));
  const learnerWords = learner.filter((word) => !isSilence(word));

  if (refWords.length === learnerWords.length) {
    return refWords.map((word, index) => [word, learnerWords[index]!]);
  }

  // Count mismatch (an inserted/dropped word) — walk both lists and pair
  // on matching text, skipping unmatched entries, so one mismatch doesn't
  // throw off every pair after it.
  const pairs: Array<[WordAlignment, WordAlignment]> = [];
  let i = 0;
  let j = 0;
  while (i < refWords.length && j < learnerWords.length) {
    if (refWords[i]!.text === learnerWords[j]!.text) {
      pairs.push([refWords[i]!, learnerWords[j]!]);
      i += 1;
      j += 1;
      continue;
    }
    // Look ahead a short distance on each side for a resync point.
    const aheadInLearner = learnerWords
      .slice(j + 1, j + 4)
      .findIndex((word) => word.text === refWords[i]!.text);
    const aheadInRef = refWords
      .slice(i + 1, i + 4)
      .findIndex((word) => word.text === learnerWords[j]!.text);
    if (aheadInLearner !== -1 && (aheadInRef === -1 || aheadInLearner <= aheadInRef)) {
      j += aheadInLearner + 1;
    } else if (aheadInRef !== -1) {
      i += aheadInRef + 1;
    } else {
      i += 1;
      j += 1;
    }
  }
  return pairs;
}

const WORD_DURATION_RATIO_THRESHOLD = 0.35;
const WORD_DURATION_ABS_THRESHOLD_S = 0.05;
const LONG_PHONE_RATIO_LOW = 0.6;
const LONG_PHONE_RATIO_HIGH = 1.6;
const LONG_PHONE_RATIO_HIGH_CONFIDENCE_LOW = 0.4;
const LONG_PHONE_RATIO_HIGH_CONFIDENCE_HIGH = 2.5;
const LONG_PHONE_ABS_THRESHOLD_S = 0.025;
const MIN_PHONE_DURATION_S = 0.01;
/** Fewest ordinary morae an utterance needs before its median duration counts as a pace. */
const MIN_PACE_MORAE = 8;
/** Ignore sub-30ms spans (dropped devoiced vowels, aligner slivers) when estimating pace. */
const MIN_PACE_MORA_S = 0.03;
const SPECIAL_MORA_KANA = new Set(['ー', 'っ', 'ん', '?']);
const OVERLENGTH_RATIO = 2.0;
const OVERLENGTH_ABS_THRESHOLD_S = 0.06;

const isOrdinaryMora = (mora: SoundedMora) => !SPECIAL_MORA_KANA.has(mora.kana);

function wordMorae(word: WordAlignment): SoundedMora[] | null {
  return phonesToSoundedMorae(word.phones);
}

/**
 * One speaker's pace: the median duration of an ordinary (not ー/っ/ん) mora across the whole
 * utterance, or null when too little of it parses to trust. Dividing durations by this lets a
 * slower or faster take be compared to the reference by *proportion of a mora*, so a deliberately
 * slow shadowing pass doesn't read as every long vowel being long, and a rushed one doesn't hide a
 * short long vowel.
 */
export function paceUnitSeconds(words: readonly WordAlignment[]): number | null {
  const durations: number[] = [];
  for (const word of words) {
    if (isSilence(word)) continue;
    const morae = wordMorae(word);
    if (!morae) continue;
    for (const mora of morae) {
      const d = mora.end - mora.start;
      if (isOrdinaryMora(mora) && d >= MIN_PACE_MORA_S) durations.push(d);
    }
  }
  if (durations.length < MIN_PACE_MORAE) return null;
  durations.sort((a, b) => a - b);
  const mid = Math.floor(durations.length / 2);
  return durations.length % 2 ? durations[mid]! : (durations[mid - 1]! + durations[mid]!) / 2;
}

function wordDuration(word: WordAlignment): number {
  return word.end - word.start;
}

export function buildWordTimingObservations({
  reference,
  learner,
}: {
  reference: AlignmentResult;
  learner: AlignmentResult;
}): TimingObservation[] {
  const observations: TimingObservation[] = [];
  const pairs = pairWords(reference.words, learner.words);
  const refUnit = paceUnitSeconds(reference.words);
  const learnerUnit = paceUnitSeconds(learner.words);
  /** learner pace ÷ reference pace; a reference duration scaled by this is what the same proportions would take at the learner's pace. */
  const paceScale = refUnit && learnerUnit ? learnerUnit / refUnit : null;

  pairs.forEach(([refWord, learnerWord], pairIndex) => {
    const refDuration = wordDuration(refWord);
    const learnerDuration = wordDuration(learnerWord);
    const ratio = refDuration > 0 ? learnerDuration / refDuration : 1;
    const absDiff = Math.abs(learnerDuration - refDuration);
    if (
      Math.abs(ratio - 1) > WORD_DURATION_RATIO_THRESHOLD &&
      absDiff > WORD_DURATION_ABS_THRESHOLD_S
    ) {
      observations.push({
        id: `word-duration-${pairIndex}`,
        kind: 'word-duration',
        confidence: 'medium',
        severity: Math.min(1, Math.abs(ratio - 1)),
        segment: { startMs: refWord.start * 1000, endMs: refWord.end * 1000 },
        timing: { pairIndex, refMs: refDuration * 1000, learnerMs: learnerDuration * 1000 },
        message:
          ratio > 1
            ? `You were slower than the reference during 「${displayWordText(refWord.text)}」.`
            : `You were faster than the reference during 「${displayWordText(refWord.text)}」.`,
        detail: `Reference ${(refDuration * 1000).toFixed(0)}ms, yours ${(learnerDuration * 1000).toFixed(0)}ms.`,
      });
    }

    const refLong = findLongPhones(refWord);
    const learnerLong = findLongPhones(learnerWord);
    const kinds: Array<'consonant' | 'vowel'> = ['consonant', 'vowel'];
    for (const kind of kinds) {
      const refOfKind = refLong.filter((item) => item.kind === kind);
      const learnerOfKind = learnerLong.filter((item) => item.kind === kind);
      refOfKind.forEach((refItem, kindIndex) => {
        const learnerItem = learnerOfKind[kindIndex];
        const refPhoneDuration = refItem.phone.end - refItem.phone.start;
        const learnerPhoneDuration = learnerItem
          ? learnerItem.phone.end - learnerItem.phone.start
          : MIN_PHONE_DURATION_S;
        // Compare at the learner's own pace when both paces are known: expected = what the
        // reference's length would be if it were spoken as fast/slow as this take.
        const expectedDuration = refPhoneDuration * (paceScale ?? 1);
        const phoneRatio = expectedDuration > 0 ? learnerPhoneDuration / expectedDuration : 1;
        const phoneAbsDiff = Math.abs(learnerPhoneDuration - expectedDuration);
        if (
          (phoneRatio < LONG_PHONE_RATIO_LOW || phoneRatio > LONG_PHONE_RATIO_HIGH) &&
          phoneAbsDiff > LONG_PHONE_ABS_THRESHOLD_S
        ) {
          const isStark =
            phoneRatio < LONG_PHONE_RATIO_HIGH_CONFIDENCE_LOW ||
            phoneRatio > LONG_PHONE_RATIO_HIGH_CONFIDENCE_HIGH;
          const confidence = isStark ? 'high' : 'medium';
          const longer = phoneRatio > 1;
          const degree = isStark ? (longer ? 'much longer' : 'much shorter') : longer ? 'longer' : 'shorter';
          observations.push({
            id: `long-phone-${kind}-${pairIndex}-${kindIndex}`,
            kind: kind === 'consonant' ? 'sokuon_timing' : 'long_vowel_timing',
            confidence,
            // Symmetric between "half as long" and "twice as long" —
            // unlike a plain |ratio - 1|, which would score those very
            // differently even though both are equally notable.
            severity: Math.min(1, Math.abs(Math.log2(phoneRatio)) / 2),
            segment: { startMs: refWord.start * 1000, endMs: refWord.end * 1000 },
            timing: {
              pairIndex,
              refMs: refPhoneDuration * 1000,
              learnerMs: learnerPhoneDuration * 1000,
              phoneKind: kind,
            },
            message:
              kind === 'consonant'
                ? `Your 「っ」 in 「${displayWordText(refWord.text)}」 is ${degree} than the reference.`
                : `Your long vowel in 「${displayWordText(refWord.text)}」 is ${degree} than the reference.`,
            detail:
              `Reference ${(refPhoneDuration * 1000).toFixed(0)}ms, yours ${(learnerPhoneDuration * 1000).toFixed(0)}ms` +
              (paceScale
                ? ` (at your pace the reference's length would be about ${(expectedDuration * 1000).toFixed(0)}ms).`
                : '.'),
          });
        }
      });
    }

    // A short vowel/mora you stretched: the mirror image of a missing long vowel
    // (おばさん → おばーさん). Only when both sides parse to the same kana, so
    // the moras really are the same ones.
    if (paceScale) {
      const refMorae = wordMorae(refWord);
      const learnerMorae = wordMorae(learnerWord);
      if (
        refMorae &&
        learnerMorae &&
        refMorae.length === learnerMorae.length &&
        refMorae.every((m, i) => m.kana === learnerMorae[i]!.kana)
      ) {
        let worst: { index: number; ratio: number; expected: number; actual: number } | null = null;
        refMorae.forEach((refMora, index) => {
          if (!isOrdinaryMora(refMora)) return;
          const expected = (refMora.end - refMora.start) * paceScale;
          const actual = learnerMorae[index]!.end - learnerMorae[index]!.start;
          if (expected < MIN_PACE_MORA_S) return; // a dropped/devoiced mora has no real length to compare
          const ratio = actual / expected;
          if (ratio > OVERLENGTH_RATIO && actual - expected > OVERLENGTH_ABS_THRESHOLD_S && (!worst || ratio > worst.ratio)) {
            worst = { index, ratio, expected, actual };
          }
        });
        if (worst) {
          const hit = worst as { index: number; ratio: number; expected: number; actual: number };
          observations.push({
            id: `mora-overlength-${pairIndex}-${hit.index}`,
            kind: 'mora_overlength',
            confidence: 'medium',
            severity: Math.min(1, Math.log2(hit.ratio) / 3),
            segment: { startMs: refWord.start * 1000, endMs: refWord.end * 1000 },
            timing: { pairIndex, refMs: hit.expected * 1000, learnerMs: hit.actual * 1000 },
            message: `Your 「${refMorae[hit.index]!.kana}」 in 「${displayWordText(refWord.text)}」 is held longer than the reference — it should be a short beat.`,
            detail: `Yours ${(hit.actual * 1000).toFixed(0)}ms; at your pace the reference would take about ${(hit.expected * 1000).toFixed(0)}ms.`,
          });
        }
      }
    }
  });

  return observations;
}

export interface TimingChartPhone {
  /** 「っ」 for a held consonant, 「ー」 for a long vowel. */
  label: string;
  refMs: number;
  learnerMs: number;
  confidence: TimingObservation['confidence'];
}

export interface TimingChartRow {
  text: string;
  refMs: number;
  learnerMs: number;
  /** Set when the word's overall duration was called out (slower/faster). */
  flagged: boolean;
  phones: TimingChartPhone[];
}

/**
 * Every paired word with both durations — flagged or not, so the chart shows where you were
 * fine as well as where you were off — plus the held-consonant / long-vowel calls attached to
 * the word they belong to. Pairs and calls come from `buildWordTimingObservations`, so the chart
 * can never disagree with the text.
 */
export function buildTimingChartRows({
  reference,
  learner,
  observations,
}: {
  reference: AlignmentResult;
  learner: AlignmentResult;
  observations: readonly TimingObservation[];
}): TimingChartRow[] {
  return pairWords(reference.words, learner.words).map(([refWord, learnerWord], pairIndex) => {
    const mine = observations.filter((o) => o.timing?.pairIndex === pairIndex);
    return {
      text: displayWordText(refWord.text),
      refMs: wordDuration(refWord) * 1000,
      learnerMs: wordDuration(learnerWord) * 1000,
      flagged: mine.some((o) => o.kind === 'word-duration'),
      phones: mine
        .filter((o) => o.timing?.phoneKind)
        .map((o) => ({
          label: o.timing!.phoneKind === 'consonant' ? 'っ' : 'ー',
          refMs: o.timing!.refMs,
          learnerMs: o.timing!.learnerMs,
          confidence: o.confidence,
        })),
    };
  });
}
