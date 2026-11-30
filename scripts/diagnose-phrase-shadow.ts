/**
 * Read-only: how is phrase shadowing being used? Counts `phrase_shadow` learning events by outcome,
 * distinct sentences, sentences shadowed on more than one visit, span lengths and per-day volume
 * (docs/ROADMAP.md, "Phrase shadowing"). Self-ratings only; read the counts, not just the shares.
 *
 * Usage: npm run diagnose:phrase-shadow [-- --json]
 */
import { fetchAll, requireAuthedUser } from './lib/scriptHelpers';
import { createScriptSupabaseClient } from './lib/scriptSupabaseClient';

interface Row {
  action: string;
  sentenceId: string;
  visitId: string;
  outcome: string | null;
  timestamp: string;
  spanMs: number | null;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function main() {
  const json = process.argv.includes('--json');
  const supabase = await createScriptSupabaseClient();
  const user = await requireAuthedUser(supabase);
  const rows = (
    await fetchAll<Row>(
      supabase,
      'sentence_learning_events',
      'id,action,visit_id,sentence_id,outcome,timestamp,range_start_ms,range_end_ms',
      user.id,
      (r) => ({
        action: String(r.action),
        sentenceId: String(r.sentence_id),
        visitId: String(r.visit_id),
        outcome: r.outcome == null ? null : String(r.outcome),
        timestamp: String(r.timestamp),
        spanMs:
          typeof r.range_start_ms === 'number' && typeof r.range_end_ms === 'number'
            ? r.range_end_ms - r.range_start_ms
            : null,
      }),
    )
  ).filter((row) => row.action === 'phrase_shadow');

  const byOutcome: Record<string, number> = {};
  const perDay: Record<string, number> = {};
  const visitsBySentence = new Map<string, Set<string>>();
  for (const row of rows) {
    const outcome = row.outcome ?? 'none';
    byOutcome[outcome] = (byOutcome[outcome] ?? 0) + 1;
    const day = row.timestamp.slice(0, 10);
    perDay[day] = (perDay[day] ?? 0) + 1;
    const visits = visitsBySentence.get(row.sentenceId) ?? new Set<string>();
    visits.add(row.visitId);
    visitsBySentence.set(row.sentenceId, visits);
  }
  const summary = {
    events: rows.length,
    sentences: visitsBySentence.size,
    sentencesOnMultipleVisits: [...visitsBySentence.values()].filter((v) => v.size > 1).length,
    withoutSpan: rows.filter((r) => r.spanMs == null).length,
    medianSpanMs: median(rows.flatMap((r) => (r.spanMs == null ? [] : [r.spanMs]))),
    byOutcome,
    perDay,
  };
  if (json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  console.log(
    `phrase_shadow events: ${summary.events} over ${summary.sentences} sentences ` +
      `(${summary.sentencesOnMultipleVisits} on more than one visit)`,
  );
  console.log(`Median span: ${summary.medianSpanMs ?? 'n/a'} ms; events without a span: ${summary.withoutSpan}`);
  console.log('By outcome:', byOutcome);
  console.log('Per day:', perDay);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
