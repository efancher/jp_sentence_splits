/**
 * Detect sentences whose `inline_reading` gives the same reading to every
 * occurrence of a digit+counter span (`6日[むいか]` … `6日[むいか]`). The
 * morphology lookup has no per-occurrence context, so when a speaker contrasts
 * two readings of one written form (date むいか vs. duration ろくにち) both
 * occurrences get the date reading. Used by `scripts/fix-repeated-counter-readings.ts`.
 */

// digits + one kanji counter + bracketed reading, as written by inlineReadingFromTokens
const COUNTER_SPAN = /([0-9０-９]+)([日月年時分人週回歳])\[([^\]]+)\]/g;

export interface CounterSpan {
  surface: string;
  reading: string;
  index: number;
}

export function counterSpans(inlineReading: string): CounterSpan[] {
  const spans: CounterSpan[] = [];
  for (const match of inlineReading.matchAll(COUNTER_SPAN)) {
    spans.push({
      surface: `${match[1]}${match[2]}`,
      reading: match[3],
      index: match.index ?? 0,
    });
  }
  return spans;
}

/** Surfaces occurring 2+ times in one sentence, all with the same stored reading. */
export function findRepeatedCounterReadings(inlineReading: string): CounterSpan[][] {
  const bySurface = new Map<string, CounterSpan[]>();
  for (const span of counterSpans(inlineReading)) {
    const list = bySurface.get(span.surface) ?? [];
    list.push(span);
    bySurface.set(span.surface, list);
  }
  return [...bySurface.values()].filter(
    (list) => list.length >= 2 && list.every((s) => s.reading === list[0].reading),
  );
}

/** Replace the Nth (0-based) occurrence of `surface[...]` with `surface[newReading]`. */
export function replaceNthCounterReading(
  inlineReading: string,
  surface: string,
  nth: number,
  newReading: string,
): string | null {
  let seen = -1;
  let replaced = false;
  const out = inlineReading.replace(COUNTER_SPAN, (whole, digits: string, counter: string) => {
    if (`${digits}${counter}` !== surface) return whole;
    seen += 1;
    if (seen !== nth) return whole;
    replaced = true;
    return `${surface}[${newReading}]`;
  });
  return replaced ? out : null;
}
