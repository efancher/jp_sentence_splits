import { describe, expect, it } from 'vitest';
import type { PhoneAlignment, WordAlignment } from '../src/domain/types';
import {
  buildAcousticSpotCheckObservations,
  buildDevoicingObservations,
  buildFricativeObservations,
  buildVowelQualityObservations,
  frameFormants,
  periodicity,
  spectralCentroid,
  vowelFormants,
} from '../src/lib/acousticSpotChecks';
import type { CanonicalAudio } from '../src/lib/waveform';

const SR = 16_000;

/** Pulse train through cascaded 2-pole resonators: a crude vowel with chosen F1/F2/F3. */
function vowel(seconds: number, f1: number, f2: number, f0 = 110): Float32Array {
  const n = Math.round(seconds * SR);
  let x = new Float64Array(n);
  const period = Math.round(SR / f0);
  for (let i = 0; i < n; i += period) x[i] = 1;
  for (const [f, bw] of [
    [f1, 80],
    [f2, 110],
    [2800, 150],
    [3600, 200],
  ] as const) {
    const r = Math.exp((-Math.PI * bw) / SR);
    const a1 = -2 * r * Math.cos((2 * Math.PI * f) / SR);
    const a2 = r * r;
    const y = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
      y[i] = x[i]! - a1 * (y[i - 1] ?? 0) - a2 * (y[i - 2] ?? 0);
    }
    x = y;
  }
  let peak = 0;
  for (const value of x) peak = Math.max(peak, Math.abs(value));
  peak ||= 1;
  return Float32Array.from(x, (value) => (value / peak) * 0.5);
}

let seed = 1;
const rand = () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296 - 0.5;
};

/** White noise, differenced (bright) or smoothed (dull). */
function noise(seconds: number, tone: 'bright' | 'dull'): Float32Array {
  const n = Math.round(seconds * SR);
  const out = new Float32Array(n);
  let prev = 0;
  let prevIn = 0;
  for (let i = 0; i < n; i += 1) {
    const w = rand();
    if (tone === 'bright') {
      out[i] = w - prevIn;
      prevIn = w;
    } else {
      prev = 0.85 * prev + 0.15 * w;
      out[i] = prev * 3;
    }
  }
  return out;
}

function concat(parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const audioOf = (samples: Float32Array): CanonicalAudio => ({
  samples,
  sampleRate: SR,
  durationSeconds: samples.length / SR,
});

const VOWELS: Record<string, [number, number]> = {
  a: [750, 1300],
  i: [300, 2300],
  ɨ: [330, 1350],
  e: [500, 1900],
  o: [500, 900],
};

interface Spec {
  text: string;
  kind: 'vowel' | 'noise';
  seconds: number;
  formants?: [number, number];
  tone?: 'bright' | 'dull';
}

/** Builds one clip (one word per spec list) with a matching alignment. */
function clip(specs: Spec[][]): { audio: CanonicalAudio; words: WordAlignment[] } {
  const parts: Float32Array[] = [];
  const words: WordAlignment[] = [];
  let t = 0;
  for (const spec of specs) {
    const phones: PhoneAlignment[] = [];
    const wordStart = t;
    for (const s of spec) {
      const samples =
        s.kind === 'vowel'
          ? vowel(s.seconds, ...(s.formants ?? VOWELS[s.text]!))
          : noise(s.seconds, s.tone ?? 'bright');
      parts.push(samples);
      phones.push({ start: t, end: t + s.seconds, text: s.text });
      t += s.seconds;
    }
    words.push({ start: wordStart, end: t, text: phones.map((p) => p.text).join(''), phones });
  }
  return { audio: audioOf(concat(parts)), words };
}

const v = (text: string, formants?: [number, number]): Spec => ({
  text,
  kind: 'vowel',
  seconds: 0.14,
  formants,
});
const n = (text: string, tone: 'bright' | 'dull' = 'bright', seconds = 0.08): Spec => ({
  text,
  kind: 'noise',
  seconds,
  tone,
});

describe('acoustic primitives', () => {
  it('recovers F1/F2 of a synthetic vowel within ~12%', () => {
    const f = frameFormants(vowel(0.05, 750, 1300).subarray(0, 480), SR)!;
    expect(f[0]).toBeGreaterThan(750 * 0.88);
    expect(f[0]).toBeLessThan(750 * 1.12);
    expect(f[1]).toBeGreaterThan(1300 * 0.88);
    expect(f[1]).toBeLessThan(1300 * 1.12);
    const mid = vowelFormants(audioOf(vowel(0.2, 300, 2300)), 0, 0.2)!;
    expect(mid[1]).toBeGreaterThan(2000);
  });

  it('separates voiced from noisy spans and bright from dull noise', () => {
    expect(periodicity(audioOf(vowel(0.1, 500, 1500)), 0, 0.1)!).toBeGreaterThan(0.6);
    expect(periodicity(audioOf(noise(0.1, 'bright')), 0, 0.1)!).toBeLessThan(0.3);
    expect(spectralCentroid(audioOf(noise(0.1, 'bright')), 0, 0.1)!).toBeGreaterThan(
      spectralCentroid(audioOf(noise(0.1, 'dull')), 0, 0.1)! * 2,
    );
  });
});

const sentence = (shift: (kana: string) => [number, number] | undefined) =>
  clip(
    ['a', 'i', 'ɨ', 'e', 'o', 'a', 'i', 'ɨ', 'e', 'o', 'a', 'i', 'ɨ', 'e', 'o'].map((k) => [
      v(k, shift(k)),
    ]),
  );

describe('vowel quality', () => {
  it('stays quiet when both takes share a vowel space (even a different voice scale)', () => {
    const ref = sentence(() => undefined);
    const learner = sentence((k) => [VOWELS[k]![0] * 0.85, VOWELS[k]![1] * 0.85]);
    expect(buildVowelQualityObservations(ref, learner)).toEqual([]);
  });

  it("flags a vowel that moves relative to the rest of the learner's own vowels", () => {
    const ref = sentence(() => undefined);
    // う spread/fronted like い.
    const learner = sentence((k) => (k === 'ɨ' ? [310, 2100] : undefined));
    const obs = buildVowelQualityObservations(ref, learner);
    const u = obs.find((o) => o.id === 'vowel-quality-う');
    expect(u).toBeDefined();
    expect(u!.message).toContain('forward');
    expect(u!.confidence).not.toBe('high');
  });

  it('needs enough vowels to normalise on', () => {
    const tiny = clip([[v('a')], [v('i')]]);
    expect(buildVowelQualityObservations(tiny, tiny)).toEqual([]);
  });
});

describe('devoiced vowels', () => {
  const word = (middle: Spec) => clip([[n('k', 'bright', 0.06), middle, n('t', 'bright', 0.06)]]);

  it('flags a vowel voiced by the learner that the reference whispers', () => {
    const obs = buildDevoicingObservations(word(n('ɨ')), word(v('ɨ')));
    expect(obs).toHaveLength(1);
    expect(obs[0]!.kind).toBe('vowel_devoicing');
    expect(obs[0]!.confidence).toBe('low');
  });

  it('is quiet when both voice it, or when the vowel is not between voiceless consonants', () => {
    expect(buildDevoicingObservations(word(v('ɨ')), word(v('ɨ')))).toEqual([]);
    const voicedCtx = (middle: Spec) => clip([[v('a'), middle, v('a')]]);
    expect(buildDevoicingObservations(voicedCtx(n('ɨ')), voicedCtx(v('ɨ')))).toEqual([]);
  });
});

describe('fricative shape', () => {
  const frics = (tone: (i: number) => 'bright' | 'dull', labels: string[]) =>
    clip(labels.map((label, i) => [v('a'), n(label, tone(i), 0.12), v('a')]));
  const labels = ['s', 'ɕ', 's', 'ɕ', 's', 'ɕ'];

  it("flags one fricative class drifting relative to the speaker's others", () => {
    const ref = frics((i) => (i % 2 === 0 ? 'bright' : 'dull'), labels);
    const learner = frics(() => 'bright', labels);
    const obs = buildFricativeObservations(ref, learner);
    expect(obs.length).toBeGreaterThan(0);
    expect(obs.every((o) => o.kind === 'fricative_shape' && o.confidence === 'low')).toBe(true);
  });

  it('is quiet when both takes match', () => {
    const ref = frics((i) => (i % 2 === 0 ? 'bright' : 'dull'), labels);
    expect(buildFricativeObservations(ref, ref)).toEqual([]);
  });
});

describe('buildAcousticSpotCheckObservations', () => {
  it('honours the reference time offset', () => {
    const ref = sentence(() => undefined);
    const shifted = {
      audio: ref.audio,
      words: ref.words.map((w) => ({
        ...w,
        start: w.start + 2,
        end: w.end + 2,
        phones: w.phones.map((p) => ({ ...p, start: p.start + 2, end: p.end + 2 })),
      })),
      timeOffsetSeconds: 2,
    };
    expect(buildAcousticSpotCheckObservations(shifted, ref)).toEqual([]);
    const moved = sentence((k) => (k === 'ɨ' ? [310, 2100] : undefined));
    expect(buildAcousticSpotCheckObservations(shifted, moved).length).toBeGreaterThan(0);
  });
});
