/**
 * Corrects the standalone word 他 ("other": 他の, 他に, 他にも…) from た to ほか.
 * UniDic's first pick for the surface is た, so mined sentences carry
 * `他[た]` in `inline_reading`, a た at the same spot in `reading_only`, and a
 * た reading on the 他 entry of `vocabulary_suggestions` (reported in-app
 * 2026-12-20 on "7月、8月が北海道の夏で、他の日本の地域…"). The vocabulary_items
 * row for 他 already reads ほか; compounds such as 他人 are untouched.
 *
 * Dry-run by default; --apply writes. Idempotent: rows already reading ほか no
 * longer contain 他[た]. Planning logic lives in lib/hokaReading.ts (tested).
 *
 * Usage: npm run fix:hoka-readings -- [--apply]
 */
import { parseApplyFlag, requireAuthedUser } from './lib/scriptHelpers';
import { createScriptSupabaseClient } from './lib/scriptSupabaseClient';
import { planHokaFix, type HokaSentence } from './lib/hokaReading';

const COLUMNS = 'id, japanese, inline_reading, reading_only, vocabulary_suggestions, target_vocabulary';

async function main() {
  const apply = parseApplyFlag(process.argv.slice(2));
  const supabase = await createScriptSupabaseClient();
  const user = await requireAuthedUser(supabase);

  const rows: HokaSentence[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from('sentences')
      .select(COLUMNS)
      .eq('owner_id', user.id)
      .is('deleted_at', null)
      .like('japanese', '%他%')
      .order('id')
      .range(from, from + 999);
    if (error) throw new Error(`Failed to fetch sentences: ${error.message}`);
    rows.push(...((data ?? []) as unknown as HokaSentence[]));
    if (!data || data.length < 1000) break;
  }
  console.log(`Scanned ${rows.length} sentence(s) containing 他.`);

  let fixed = 0;
  let flagged = 0;
  for (const row of rows) {
    const plan = planHokaFix(row);
    if (!plan) continue;
    for (const note of plan.notes) {
      flagged += 1;
      console.log(`\n  ${row.id}  ${row.japanese}\n    NOTE: ${note}`);
    }
    if (Object.keys(plan.patch).length === 0) continue;
    fixed += 1;
    console.log(`\n  ${row.id}  ${row.japanese}`);
    const p = plan.patch;
    if (p.inline_reading) console.log(`    inline_reading: ${row.inline_reading}\n                 -> ${p.inline_reading}`);
    if (p.reading_only) console.log(`    reading_only:   ${row.reading_only}\n                 -> ${p.reading_only}`);
    if (p.vocabulary_suggestions) console.log('    vocabulary_suggestions: 他 た -> ほか');
    if (p.target_vocabulary) console.log('    target_vocabulary: 他 た -> ほか');
    if (apply) {
      const { error } = await supabase.from('sentences').update(p).eq('id', row.id);
      if (error) throw new Error(`Failed to update sentence ${row.id}: ${error.message}`);
    }
  }
  console.log(`\nDone. ${fixed} sentence(s) ${apply ? 'fixed' : 'would be fixed'}; ${flagged} note(s).`);
  if (!apply) console.log('Dry run — nothing written. Re-run with --apply to write.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
