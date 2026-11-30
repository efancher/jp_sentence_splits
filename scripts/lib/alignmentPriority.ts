/**
 * Order for the reference-alignment backfill. A chunk chain needs a stored alignment and a sentence long
 * enough to cut into 3+ duration-sized rungs: `diagnose:chunk-chain` (2026-11-30) found 10% of sentences
 * under 10 characters reach 3 chunks against 83% at 10-19 and 100% from 20, so aligning the longer
 * sentences first spends the aligner's time where the chain can actually use it. Stable within a tier
 * (input order is kept), and nothing is dropped: short sentences still get aligned, last.
 */
export const CHAIN_ELIGIBLE_MIN_CHARS = 10;

export function isChainEligibleLength(japanese: string): boolean {
  return japanese.trim().length >= CHAIN_ELIGIBLE_MIN_CHARS;
}

export function prioritiseForAlignment<T extends { sentenceId: string }>(
  rows: readonly T[],
  japaneseBySentenceId: ReadonlyMap<string, string>,
): T[] {
  const eligible: T[] = [];
  const rest: T[] = [];
  for (const row of rows) {
    (isChainEligibleLength(japaneseBySentenceId.get(row.sentenceId) ?? '') ? eligible : rest).push(row);
  }
  return [...eligible, ...rest];
}
