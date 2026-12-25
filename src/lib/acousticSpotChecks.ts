import type { PhoneAlignment, WordAlignment } from '../domain/types';
import type { TimingObservation } from './timingObservations';
import type { CanonicalAudio } from './waveform';
import { displayWordText, pairWords } from './wordTimingObservations';

/**
 * Narrow, CPU-only acoustic spot-checks on forced-aligned spans (ROADMAP:
 * segmental pronunciation feedback, step 2). The aligner can't tell a
 * substituted sound from a right one, so these measure the audio directly:
 *
 *  1. Vowel quality — per-vowel F1/F2 (LPC), z-scored within each speaker's
 *     own take (Lobanov) so a deeper/quieter voice isn't compared to the
 *     reference's absolute values, then compared per vowel category.
 *  2. Devoiced vowels — a high vowel the reference whispers (い/う between
 *     voiceless consonants) that the learner fully voices.
 *  3. Fricative shape — spectral centroid of s/sh/f/ts, after dividing out
 *     each speaker's median fricative centroid, so only the *relative* shape
 *     (し drifting toward す, say) is called out.
 *
 * Messages name the acoustic cause, never a tongue position: audio can't see
 * articulation. Everything is capped at medium confidence and needs several
 * tokens before it says anything.
 */

export interface AcousticSide {
  audio: CanonicalAudio;
  words: WordAlignment[];
  /** Subtract from word/phone times to index `audio` (reference slices cut from a longer clip). */
  timeOffsetSeconds?: number;
}

// ---------------------------------------------------------------- DSP helpers

function hamming(n: number): Float64Array {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i += 1) w[i] = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (n - 1));
  return w;
}

/** Levinson-Durbin: LPC coefficients a[1..p] (a[0] = 1 implied) from autocorrelation r[0..p]. */
function levinson(r: Float64Array, order: number): Float64Array | null {
  const a = new Float64Array(order + 1);
  a[0] = 1;
  let err = r[0]!;
  if (err <= 1e-12) return null;
  for (let i = 1; i <= order; i += 1) {
    let acc = r[i]!;
    for (let j = 1; j < i; j += 1) acc += a[j]! * r[i - j]!;
    const k = -acc / err;
    const next = a.slice();
    for (let j = 1; j < i; j += 1) next[j] = a[j]! + k * a[i - j]!;
    next[i] = k;
    a.set(next);
    err *= 1 - k * k;
    if (err <= 1e-12) return null;
  }
  return a;
}

/** Roots of 1 + a1 z^-1 + … via Durand–Kerner; returns [re, im] pairs. */
function polyRoots(a: Float64Array): Array<[number, number]> {
  const n = a.length - 1;
  // Monic polynomial z^n + a1 z^(n-1) + … + an
  const roots: Array<[number, number]> = [];
  for (let i = 0; i < n; i += 1) {
    const angle = (2 * Math.PI * i) / n + 0.4;
    roots.push([0.9 * Math.cos(angle), 0.9 * Math.sin(angle)]);
  }
  const evalPoly = (re: number, im: number): [number, number] => {
    let pr = 1;
    let pi = 0;
    for (let k = 1; k <= n; k += 1) {
      const nr = pr * re - pi * im + a[k]!;
      pi = pr * im + pi * re;
      pr = nr;
    }
    return [pr, pi];
  };
  for (let iter = 0; iter < 80; iter += 1) {
    let moved = 0;
    for (let i = 0; i < n; i += 1) {
      const [zr, zi] = roots[i]!;
      const [pr, pi] = evalPoly(zr, zi);
      let dr = 1;
      let di = 0;
      for (let j = 0; j < n; j += 1) {
        if (j === i) continue;
        const er = zr - roots[j]![0];
        const ei = zi - roots[j]![1];
        const nr = dr * er - di * ei;
        di = dr * ei + di * er;
        dr = nr;
      }
      const den = dr * dr + di * di;
      if (den < 1e-300) continue;
      const qr = (pr * dr + pi * di) / den;
      const qi = (pi * dr - pr * di) / den;
      roots[i] = [zr - qr, zi - qi];
      moved = Math.max(moved, Math.hypot(qr, qi));
    }
    if (moved < 1e-9) break;
  }
  return roots;
}

/** [F1, F2] in Hz for one windowed frame, or null when the LPC poles don't give two clean formants. */
export function frameFormants(frame: Float32Array, sampleRate: number): [number, number] | null {
  const n = frame.length;
  const win = hamming(n);
  const x = new Float64Array(n);
  x[0] = frame[0]! * win[0]!;
  for (let i = 1; i < n; i += 1) x[i] = (frame[i]! - 0.97 * frame[i - 1]!) * win[i]!;
  const order = Math.round(sampleRate / 1000) + 2;
  const r = new Float64Array(order + 1);
  for (let lag = 0; lag <= order; lag += 1) {
    let s = 0;
    for (let i = lag; i < n; i += 1) s += x[i]! * x[i - lag]!;
    r[lag] = s;
  }
  r[0] = r[0]! * 1.0001 + 1e-9;
  const a = levinson(r, order);
  if (!a) return null;
  const formants: number[] = [];
  for (const [re, im] of polyRoots(a)) {
    if (im <= 0.01) continue;
    const freq = (Math.atan2(im, re) * sampleRate) / (2 * Math.PI);
    const bandwidth = (-Math.log(Math.hypot(re, im)) * sampleRate) / Math.PI;
    if (freq > 200 && freq < sampleRate / 2 - 300 && bandwidth > 0 && bandwidth < 400) {
      formants.push(freq);
    }
  }
  formants.sort((p, q) => p - q);
  if (formants.length < 2) return null;
  return [formants[0]!, formants[1]!];
}

function median(values: number[]): number {
  const sorted = [...values].sort((p, q) => p - q);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function mean(values: number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function stdev(values: number[]): number {
  const m = mean(values);
  return Math.sqrt(mean(values.map((v) => (v - m) ** 2)));
}

const FRAME_S = 0.03;
const FRAME_HOP_S = 0.01;
const MIN_VOWEL_S = 0.045;

function sliceSpan(audio: CanonicalAudio, startS: number, endS: number): Float32Array {
  const from = Math.max(0, Math.round(startS * audio.sampleRate));
  const to = Math.min(audio.samples.length, Math.round(endS * audio.sampleRate));
  return audio.samples.subarray(from, Math.max(from, to));
}

/** Median F1/F2 over the central part of a vowel interval (avoids the consonant transitions). */
export function vowelFormants(
  audio: CanonicalAudio,
  startS: number,
  endS: number,
): [number, number] | null {
  const dur = endS - startS;
  if (dur < MIN_VOWEL_S) return null;
  const from = startS + dur * 0.25;
  const to = endS - dur * 0.25;
  const frameLen = Math.round(FRAME_S * audio.sampleRate);
  const hop = Math.round(FRAME_HOP_S * audio.sampleRate);
  const span = sliceSpan(audio, from, to);
  // Short vowels: shrink the frame to fit the central span rather than dropping the token.
  const len = Math.min(frameLen, span.length);
  if (len < Math.round(0.02 * audio.sampleRate)) return null;
  const f1s: number[] = [];
  const f2s: number[] = [];
  for (let at = 0; at + len <= span.length; at += hop) {
    const pair = frameFormants(span.subarray(at, at + len), audio.sampleRate);
    if (pair) {
      f1s.push(pair[0]);
      f2s.push(pair[1]);
    }
  }
  if (f1s.length === 0) return null;
  return [median(f1s), median(f2s)];
}

/** Normalised autocorrelation peak (70–400 Hz lag range): ~1 = clearly voiced, ~0 = noise/whisper. */
export function periodicity(audio: CanonicalAudio, startS: number, endS: number): number | null {
  const x = sliceSpan(audio, startS, endS);
  if (x.length < Math.round(0.02 * audio.sampleRate)) return null;
  let energy = 0;
  for (let i = 0; i < x.length; i += 1) energy += x[i]! * x[i]!;
  if (energy < 1e-9) return 0;
  const minLag = Math.floor(audio.sampleRate / 400);
  const maxLag = Math.min(x.length - 1, Math.ceil(audio.sampleRate / 70));
  let best = 0;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let s = 0;
    let e1 = 0;
    let e2 = 0;
    for (let i = lag; i < x.length; i += 1) {
      s += x[i]! * x[i - lag]!;
      e1 += x[i]! * x[i]!;
      e2 += x[i - lag]! * x[i - lag]!;
    }
    const norm = Math.sqrt(e1 * e2);
    if (norm > 0) best = Math.max(best, s / norm);
  }
  return best;
}

function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k += 1) {
        const ur = re[i + k]!;
        const ui = im[i + k]!;
        const vr = re[i + k + len / 2]! * cr - im[i + k + len / 2]! * ci;
        const vi = re[i + k + len / 2]! * ci + im[i + k + len / 2]! * cr;
        re[i + k] = ur + vr;
        im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr;
        im[i + k + len / 2] = ui - vi;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

/** Power-weighted mean frequency (Hz) of a span, averaged over 512-sample Hann frames. */
export function spectralCentroid(audio: CanonicalAudio, startS: number, endS: number): number | null {
  const x = sliceSpan(audio, startS, endS);
  const size = 512;
  if (x.length < 128) return null;
  const win = new Float64Array(size);
  for (let i = 0; i < size; i += 1) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1));
  let num = 0;
  let den = 0;
  for (let at = 0; at < Math.max(1, x.length - size + 1); at += size / 2) {
    const re = new Float64Array(size);
    const im = new Float64Array(size);
    for (let i = 0; i < size; i += 1) re[i] = (x[at + i] ?? 0) * win[i]!;
    fft(re, im);
    for (let k = 2; k < size / 2; k += 1) {
      const p = re[k]! * re[k]! + im[k]! * im[k]!;
      num += p * ((k * audio.sampleRate) / size);
      den += p;
    }
  }
  return den > 0 ? num / den : null;
}

// ------------------------------------------------------------ phone handling

type VowelKana = 'あ' | 'い' | 'う' | 'え' | 'お';

const VOWEL_BY_BASE: Record<string, VowelKana> = {
  a: 'あ',
  i: 'い',
  ɨ: 'う',
  ɯ: 'う',
  u: 'う',
  e: 'え',
  o: 'お',
};

function baseLabel(text: string): string {
  return text.replace(/[ːʲʷˑ]|̥|̃|̊/g, '');
}

function vowelOf(phone: PhoneAlignment): VowelKana | undefined {
  return VOWEL_BY_BASE[baseLabel(phone.text)];
}

const FRICATIVES = new Set(['s', 'ɕ', 'ɸ', 'ts', 'h', 'ç']);

function fricativeOf(phone: PhoneAlignment): string | undefined {
  const base = baseLabel(phone.text);
  return FRICATIVES.has(base) ? base : undefined;
}

const VOICELESS = new Set(['k', 'p', 't', 's', 'ɕ', 'ɸ', 'ts', 'tɕ', 'h', 'ç', 'c']);
const isVoicelessConsonant = (phone: PhoneAlignment | undefined): boolean =>
  !!phone && VOICELESS.has(baseLabel(phone.text));

const FRICATIVE_KANA: Record<string, string> = {
  s: 'す/さ行',
  ɕ: 'し',
  ɸ: 'ふ',
  ts: 'つ',
  h: 'は行',
  ç: 'ひ',
};

// ------------------------------------------------------------------- checks

const MIN_VOWEL_TOKENS_PER_SIDE = 3;
const MIN_VOWEL_CATEGORIES = 3;
const VOWEL_Z_GAP = 1.0;
const VOWEL_Z_GAP_MEDIUM = 1.6;

interface VowelToken {
  kana: VowelKana;
  f1: number;
  f2: number;
}

function collectVowels(side: AcousticSide, words: WordAlignment[]): VowelToken[] {
  const offset = side.timeOffsetSeconds ?? 0;
  const tokens: VowelToken[] = [];
  for (const word of words) {
    for (const phone of word.phones) {
      const kana = vowelOf(phone);
      if (!kana) continue;
      const formants = vowelFormants(side.audio, phone.start - offset, phone.end - offset);
      if (formants) tokens.push({ kana, f1: formants[0], f2: formants[1] });
    }
  }
  return tokens;
}

/** Lobanov z-scores over one speaker's tokens; null when there isn't enough spread to normalise on. */
function normalise(tokens: VowelToken[]): Map<VowelKana, { f1: number; f2: number; n: number }> | null {
  if (tokens.length < MIN_VOWEL_TOKENS_PER_SIDE * MIN_VOWEL_CATEGORIES) return null;
  const f1m = mean(tokens.map((t) => t.f1));
  const f2m = mean(tokens.map((t) => t.f2));
  const f1s = stdev(tokens.map((t) => t.f1));
  const f2s = stdev(tokens.map((t) => t.f2));
  if (f1s < 1 || f2s < 1) return null;
  const groups = new Map<VowelKana, { f1: number[]; f2: number[] }>();
  for (const t of tokens) {
    const g = groups.get(t.kana) ?? { f1: [], f2: [] };
    g.f1.push((t.f1 - f1m) / f1s);
    g.f2.push((t.f2 - f2m) / f2s);
    groups.set(t.kana, g);
  }
  const out = new Map<VowelKana, { f1: number; f2: number; n: number }>();
  for (const [kana, g] of groups) out.set(kana, { f1: mean(g.f1), f2: mean(g.f2), n: g.f1.length });
  return out;
}

export function buildVowelQualityObservations(
  reference: AcousticSide,
  learner: AcousticSide,
): TimingObservation[] {
  const pairs = pairWords(reference.words, learner.words);
  const refNorm = normalise(collectVowels(reference, pairs.map(([r]) => r)));
  const learnerNorm = normalise(collectVowels(learner, pairs.map(([, l]) => l)));
  if (!refNorm || !learnerNorm) return [];
  const observations: TimingObservation[] = [];
  for (const [kana, ref] of refNorm) {
    const mine = learnerNorm.get(kana);
    if (!mine || ref.n < 2 || mine.n < 2) continue;
    const d1 = mine.f1 - ref.f1;
    const d2 = mine.f2 - ref.f2;
    const worst = Math.abs(d2) >= Math.abs(d1) ? { axis: 'f2' as const, d: d2 } : { axis: 'f1' as const, d: d1 };
    if (Math.abs(worst.d) < VOWEL_Z_GAP) continue;
    const high = worst.d > 0;
    const quality =
      worst.axis === 'f2'
        ? high
          ? 'further forward / more spread (higher second formant)'
          : 'further back / more rounded (lower second formant)'
        : high
          ? 'more open (higher first formant)'
          : 'more closed (lower first formant)';
    const strong = Math.abs(worst.d) >= VOWEL_Z_GAP_MEDIUM && Math.min(ref.n, mine.n) >= 4;
    observations.push({
      id: `vowel-quality-${kana}`,
      kind: 'vowel_quality',
      confidence: strong ? 'medium' : 'low',
      severity: Math.min(0.5, Math.abs(worst.d) / 6),
      message: `Your 「${kana}」 vowels sound ${quality} than the reference's, relative to your other vowels.`,
      detail:
        `Measured over ${mine.n} of yours and ${ref.n} reference 「${kana}」 (each take normalised to its own vowel space, ` +
        `so voice depth and loudness don't count). Formant estimates are rough — treat as a hint.`,
    });
  }
  return observations.sort((p, q) => (q.severity ?? 0) - (p.severity ?? 0)).slice(0, 3);
}

const VOICED_PERIODICITY = 0.55;
const DEVOICED_PERIODICITY = 0.3;

export function buildDevoicingObservations(
  reference: AcousticSide,
  learner: AcousticSide,
): TimingObservation[] {
  const refOffset = reference.timeOffsetSeconds ?? 0;
  const learnerOffset = learner.timeOffsetSeconds ?? 0;
  const observations: TimingObservation[] = [];
  pairWords(reference.words, learner.words).forEach(([refWord, learnerWord], pairIndex) => {
    if (refWord.phones.length !== learnerWord.phones.length) return;
    refWord.phones.forEach((refPhone, i) => {
      const mine = learnerWord.phones[i]!;
      const kana = vowelOf(refPhone);
      if (kana !== 'い' && kana !== 'う') return;
      if (baseLabel(refPhone.text) !== baseLabel(mine.text)) return;
      if (
        !isVoicelessConsonant(refWord.phones[i - 1]) ||
        !(isVoicelessConsonant(refWord.phones[i + 1]) || i === refWord.phones.length - 1)
      ) {
        return;
      }
      const refVoicing = periodicity(reference.audio, refPhone.start - refOffset, refPhone.end - refOffset);
      const myVoicing = periodicity(learner.audio, mine.start - learnerOffset, mine.end - learnerOffset);
      if (refVoicing === null || myVoicing === null) return;
      if (refVoicing < DEVOICED_PERIODICITY && myVoicing > VOICED_PERIODICITY) {
        observations.push({
          id: `devoiced-${pairIndex}-${i}`,
          kind: 'vowel_devoicing',
          confidence: 'low',
          severity: 0.25,
          segment: { startMs: refWord.start * 1000, endMs: refWord.end * 1000 },
          message: `In 「${displayWordText(refWord.text)}」 the reference whispers the 「${kana}」 (a devoiced vowel); you voice it fully.`,
          detail: 'Native speakers usually drop the voicing of い/う between voiceless consonants. Not wrong to voice it, just more careful than the reference.',
        });
      }
    });
  });
  return observations.slice(0, 3);
}

const FRICATIVE_LOG_GAP = Math.log(1.3);
const MIN_FRICATIVE_S = 0.04;

interface FricativeToken {
  label: string;
  centroid: number;
  pairIndex: number;
  word: WordAlignment;
}

function collectFricatives(
  side: AcousticSide,
  words: WordAlignment[],
): Array<FricativeToken | undefined>[] {
  const offset = side.timeOffsetSeconds ?? 0;
  return words.map((word, pairIndex) =>
    word.phones.map((phone) => {
      const label = fricativeOf(phone);
      if (!label || phone.end - phone.start < MIN_FRICATIVE_S) return undefined;
      const centroid = spectralCentroid(side.audio, phone.start - offset, phone.end - offset);
      return centroid === null ? undefined : { label, centroid, pairIndex, word };
    }),
  );
}

export function buildFricativeObservations(
  reference: AcousticSide,
  learner: AcousticSide,
): TimingObservation[] {
  const pairs = pairWords(reference.words, learner.words);
  const refTokens = collectFricatives(reference, pairs.map(([r]) => r));
  const learnerTokens = collectFricatives(learner, pairs.map(([, l]) => l));
  const matched: Array<{ ref: FricativeToken; mine: FricativeToken; index: number }> = [];
  pairs.forEach(([refWord, learnerWord], pairIndex) => {
    if (refWord.phones.length !== learnerWord.phones.length) return;
    refTokens[pairIndex]!.forEach((ref, i) => {
      const mine = learnerTokens[pairIndex]![i];
      if (ref && mine && ref.label === mine.label) matched.push({ ref, mine, index: i });
    });
  });
  if (matched.length < 4) return [];
  // Divide out each speaker's overall fricative brightness (voice/mic/sample-rate differences).
  const refMedian = median(matched.map((m) => m.ref.centroid));
  const mineMedian = median(matched.map((m) => m.mine.centroid));
  const byLabel = new Map<string, number[]>();
  const worstByLabel = new Map<string, (typeof matched)[number]>();
  for (const m of matched) {
    const logGap = Math.log(m.mine.centroid / mineMedian) - Math.log(m.ref.centroid / refMedian);
    const list = byLabel.get(m.ref.label) ?? [];
    list.push(logGap);
    byLabel.set(m.ref.label, list);
    const prev = worstByLabel.get(m.ref.label);
    if (!prev) worstByLabel.set(m.ref.label, m);
  }
  const observations: TimingObservation[] = [];
  for (const [label, gaps] of byLabel) {
    if (gaps.length < 2) continue;
    const gap = median(gaps);
    if (Math.abs(gap) < FRICATIVE_LOG_GAP) continue;
    const m = worstByLabel.get(label)!;
    const kana = FRICATIVE_KANA[label] ?? label;
    observations.push({
      id: `fricative-${label}`,
      kind: 'fricative_shape',
      confidence: 'low',
      severity: Math.min(0.4, Math.abs(gap)),
      segment: { startMs: m.ref.word.start * 1000, endMs: m.ref.word.end * 1000 },
      message:
        gap > 0
          ? `Your 「${kana}」 hiss is brighter / sharper than the reference's — try a softer, more rounded friction.`
          : `Your 「${kana}」 hiss is duller / more muffled than the reference's — try a crisper, narrower friction.`,
      detail:
        `Across ${gaps.length} 「${kana}」 sounds, relative to your other fricatives (so mic and voice differences cancel). ` +
        'Audio can only show the sound, not where the tongue was.',
    });
  }
  return observations.sort((p, q) => (q.severity ?? 0) - (p.severity ?? 0)).slice(0, 2);
}

export function buildAcousticSpotCheckObservations(
  reference: AcousticSide,
  learner: AcousticSide,
): TimingObservation[] {
  return [
    ...buildVowelQualityObservations(reference, learner),
    ...buildDevoicingObservations(reference, learner),
    ...buildFricativeObservations(reference, learner),
  ];
}
