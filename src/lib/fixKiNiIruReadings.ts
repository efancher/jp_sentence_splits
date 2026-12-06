/**
 * unidic-lite reads every form of 入る as はいる, including inside 気に入る /
 * お気に入り, where it is いる. The mining service now overrides this
 * (`ki_ni_iru_override`, server/youtube-mining/app/readings.py); these helpers
 * correct rows written before that.
 */

// `気[き]に入り[はいり]`, `気[き]に入っ[はいっ]` … -> `…[いり]`, `…[いっ]`.
const INLINE_PATTERN = /(気\[き\]に入[^[\]]*)\[はい([^\]]*)\]/g;

export function fixKiNiIruInInlineReading(inline: string): string {
  return inline.replace(INLINE_PATTERN, '$1[い$2]');
}

// Plain kana transcription: きにはいり -> きにいり. Callers should only apply
// this to sentences whose text contains 気に入, since きには+い can occur
// elsewhere (e.g. 気には).
export function fixKiNiIruInReadingOnly(reading: string): string {
  return reading.replace(/きにはい/g, 'きにい');
}

export function sentenceHasKiNiIru(japanese: string): boolean {
  return japanese.includes('気に入');
}
