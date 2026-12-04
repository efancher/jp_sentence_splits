/**
 * Spacing for planned shadowing, modelled on how Learn works through new sentences: a sentence is
 * "new" until it has been shadowed once (a recording, a phrase pass or a chunk chain), then it leaves
 * the pool and only comes back when a spaced revisit is due. Pure; the planner supplies the passes.
 */

/** Gap in days after the 1st, 2nd, 3rd... shadowed day before the sentence is due again (the last gap repeats). */
export const SHADOW_GAP_DAYS = [3, 7, 14, 30];

export interface ShadowPass {
  sentenceId: string;
  /** ISO timestamp of a whole-sentence attempt or a phrase/chunk-chain pass. */
  at: string;
}

export interface ShadowHistory {
  /** Distinct local days with at least one pass. */
  days: number;
  /** Most recent pass (ISO). */
  lastAt: string;
}

function localDayStart(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function summarizeShadowPasses(passes: readonly ShadowPass[]): Map<string, ShadowHistory> {
  const dayKeys = new Map<string, Set<number>>();
  const last = new Map<string, string>();
  for (const pass of passes) {
    const when = new Date(pass.at);
    if (Number.isNaN(when.getTime())) continue;
    const days = dayKeys.get(pass.sentenceId) ?? new Set<number>();
    days.add(localDayStart(when));
    dayKeys.set(pass.sentenceId, days);
    const seen = last.get(pass.sentenceId);
    if (seen === undefined || pass.at > seen) last.set(pass.sentenceId, pass.at);
  }
  return new Map([...dayKeys].map(([id, days]) => [id, { days: days.size, lastAt: last.get(id)! }]));
}

/** Whole local days since the last pass (0 = today). */
export function daysSinceShadowed(history: ShadowHistory, now: Date): number {
  return Math.round((localDayStart(now) - localDayStart(new Date(history.lastAt))) / 86_400_000);
}

/** True once the gap for this many shadowed days has elapsed. Never-shadowed sentences are "new", not due. */
export function shadowRevisitDue(history: ShadowHistory | undefined, now: Date): boolean {
  if (!history) return false;
  const gap = SHADOW_GAP_DAYS[Math.min(history.days - 1, SHADOW_GAP_DAYS.length - 1)]!;
  return daysSinceShadowed(history, now) >= gap;
}
