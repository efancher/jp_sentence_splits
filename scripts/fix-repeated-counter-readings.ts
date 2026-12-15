/**
 * Scan (and optionally fix) sentences where a digit+counter span repeats with
 * the SAME reading in `inline_reading`, e.g. "6日[むいか]というのは6日[むいか]".
 * When a speaker contrasts two readings of one written form (date むいか vs.
 * duration ろくにち) the morphology lookup gives both the date reading.
 *
 * The scan is always read-only and lists every candidate for a human to listen
 * to. Only the hand-confirmed entries in CONFIRMED_FIXES are ever written, and
 * only with --apply. A fix patches `inline_reading` and `reading_only` (the
 * chosen occurrence) and is idempotent: rows already carrying the new reading
 * are skipped.
 *
 * Usage: npm run fix:repeated-counter-readings -- [--apply]
 */
import {
  findRepeatedCounterReadings,
  replaceNthCounterReading,
} from '../src/lib/repeatedCounterReadings';
import { parseApplyFlag, requireAuthedUser } from './lib/scriptHelpers';
import { createScriptSupabaseClient } from './lib/scriptSupabaseClient';

interface ConfirmedFix {
  sentenceId: string;
  surface: string;
  /** 0-based occurrence of `surface` to change. */
  nth: number;
  newReading: string;
  /** Kana spelling of the span as it appears in reading_only, and its replacement. */
  oldKana: string;
  newKana: string;
}

// Confirmed by ear (in-app reports 2026-12-13/15).
const CONFIRMED_FIXES: ConfirmedFix[] = [
  {
    sentenceId: 'sent_b3ae11eb', // 6日というのは6日ですね。
    surface: '6日', nth: 1, newReading: 'ろくにち',
    oldKana: '6か', newKana: '6にち',
  },
  {
    sentenceId: 'sent_bc8a3881', // 5日というのは、5日のことですね。
    surface: '5日', nth: 1, newReading: 'ごにち',
    oldKana: '5か', newKana: '5にち',
  },
];

interface SentenceRow {
  id: string;
  japanese: string;
  inline_reading: string | null;
  reading_only: string | null;
}

function replaceNthKana(text: string, needle: string, nth: number, replacement: string): string | null {
  let from = -1;
  for (let i = 0; i <= nth; i += 1) {
    from = text.indexOf(needle, from + 1);
    if (from === -1) return null;
  }
  return text.slice(0, from) + replacement + text.slice(from + needle.length);
}

async function main() {
  const apply = parseApplyFlag(process.argv.slice(2));
  const supabase = await createScriptSupabaseClient();
  const user = await requireAuthedUser(supabase);

  const rows: SentenceRow[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('sentences')
      .select('id, japanese, inline_reading, reading_only')
      .eq('owner_id', user.id)
      .is('deleted_at', null)
      .order('id', { ascending: true })
      .range(from, from + 999);
    if (error) throw new Error(`Failed to fetch sentences: ${error.message}`);
    rows.push(...((data ?? []) as unknown as SentenceRow[]));
    if (!data || data.length < 1000) break;
  }
  console.log(`Fetched ${rows.length} sentence(s).\n`);

  const confirmedIds = new Set(CONFIRMED_FIXES.map((f) => f.sentenceId));
  console.log('Scan: repeated counter spans with identical readings');
  let candidates = 0;
  for (const row of rows) {
    const groups = findRepeatedCounterReadings(row.inline_reading ?? '');
    if (groups.length === 0) continue;
    candidates += 1;
    const mark = confirmedIds.has(row.id) ? ' [confirmed fix]' : '';
    const detail = groups.map((g) => `${g[0].surface}[${g[0].reading}]×${g.length}`).join(', ');
    console.log(`  ${row.id}  ${row.japanese}  ${detail}${mark}`);
  }
  console.log(`  ${candidates} candidate sentence(s).\n`);

  const byId = new Map(rows.map((r) => [r.id, r]));
  let fixed = 0;
  for (const fix of CONFIRMED_FIXES) {
    const row = byId.get(fix.sentenceId);
    if (!row) {
      console.log(`Skip ${fix.sentenceId}: not found.`);
      continue;
    }
    const inline = row.inline_reading ?? '';
    const newInline = replaceNthCounterReading(inline, fix.surface, fix.nth, fix.newReading);
    if (newInline === null || newInline === inline) {
      console.log(`Skip ${fix.sentenceId}: nothing to change (already fixed?).`);
      continue;
    }
    const readingOnly = row.reading_only ?? '';
    const newReadingOnly = replaceNthKana(readingOnly, fix.oldKana, fix.nth, fix.newKana);

    const patch: Record<string, unknown> = { inline_reading: newInline };
    if (newReadingOnly !== null) patch.reading_only = newReadingOnly;
    fixed += 1;
    console.log(`Fix ${row.id}  ${row.japanese}`);
    console.log(`  inline_reading: "${inline}" -> "${newInline}"`);
    console.log(`  reading_only:   "${readingOnly}" -> "${newReadingOnly ?? '(unchanged: pattern not found)'}"`);
    if (apply) {
      const { error } = await supabase.from('sentences').update(patch).eq('id', row.id);
      if (error) throw new Error(`Failed to update ${row.id}: ${error.message}`);
    }
  }
  console.log(`\nDone. ${fixed} sentence(s) ${apply ? 'fixed' : 'would be fixed'}.`);
  if (!apply) console.log('Dry run — nothing written. Re-run with --apply to write.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
