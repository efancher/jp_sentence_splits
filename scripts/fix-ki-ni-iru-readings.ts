/**
 * One-time correction for sentences whose morphology-derived reading spells the
 * 入 in 気に入る / お気に入り as はい (お気に入り -> おきにはいり). The fixed
 * reading is いり / いっ / いら…. Surfaced by a learner report on
 * "そして装飾もきれいなので、このカフェは私のお気に入りです。".
 *
 * The morphology service now carries `ki_ni_iru_override`
 * (server/youtube-mining/app/readings.py) so new mining emits い; this script
 * fixes rows already written:
 *   - `inline_reading`: `気[き]に入り[はいり]` -> `気[き]に入り[いり]`
 *   - `reading_only`:   `きにはい…` -> `きにい…` (only on sentences containing 気に入)
 *   - `vocabulary_suggestions` / `target_vocabulary`: entries whose expression or
 *     surface contains 気に入 and whose reading/furigana has the はい form
 *
 * Dry-run by default; --apply required to write. Idempotent. Scoped to the
 * signed-in user's non-deleted sentences.
 *
 * Usage: npm run fix:ki-ni-iru-readings -- [--apply]
 */
import {
  fixKiNiIruInInlineReading,
  fixKiNiIruInReadingOnly,
  sentenceHasKiNiIru,
} from '../src/lib/fixKiNiIruReadings';
import { parseApplyFlag, requireAuthedUser } from './lib/scriptHelpers';
import { createScriptSupabaseClient } from './lib/scriptSupabaseClient';

interface VocabEntry {
  expression?: string;
  surface?: string;
  reading?: string;
  furigana?: string;
  [key: string]: unknown;
}

interface SentenceRow {
  id: string;
  japanese: string;
  inline_reading: string | null;
  reading_only: string | null;
  vocabulary_suggestions: VocabEntry[] | null;
  target_vocabulary: VocabEntry[] | null;
}

function fixVocabList(list: VocabEntry[] | null): { next: VocabEntry[] | null; changed: number } {
  if (!list) return { next: list, changed: 0 };
  let changed = 0;
  const next = list.map((entry) => {
    const text = `${entry.expression ?? ''}${entry.surface ?? ''}`;
    if (!text.includes('気に入')) return entry;
    const reading = entry.reading ? fixKiNiIruInReadingOnly(entry.reading) : entry.reading;
    const furigana = entry.furigana ? fixKiNiIruInInlineReading(entry.furigana) : entry.furigana;
    if (reading === entry.reading && furigana === entry.furigana) return entry;
    changed += 1;
    return { ...entry, reading, furigana };
  });
  return { next: changed ? next : list, changed };
}

async function main() {
  const apply = parseApplyFlag(process.argv.slice(2));
  const supabase = await createScriptSupabaseClient();
  const user = await requireAuthedUser(supabase);

  const { data, error } = await supabase
    .from('sentences')
    .select('id, japanese, inline_reading, reading_only, vocabulary_suggestions, target_vocabulary')
    .eq('owner_id', user.id)
    .is('deleted_at', null)
    .ilike('japanese', '%気に入%');
  if (error) throw new Error(`Failed to fetch sentences: ${error.message}`);

  const rows = ((data ?? []) as unknown as SentenceRow[]).filter((r) => sentenceHasKiNiIru(r.japanese));
  console.log(`Fetched ${rows.length} sentence(s) containing 気に入.`);

  let fixed = 0;
  for (const row of rows) {
    const inline = row.inline_reading ?? '';
    const newInline = fixKiNiIruInInlineReading(inline);
    const readingOnly = row.reading_only ?? '';
    const newReadingOnly = fixKiNiIruInReadingOnly(readingOnly);
    const sug = fixVocabList(row.vocabulary_suggestions);
    const tgt = fixVocabList(row.target_vocabulary);

    const patch: Record<string, unknown> = {};
    if (newInline !== inline) patch.inline_reading = newInline;
    if (newReadingOnly !== readingOnly) patch.reading_only = newReadingOnly;
    if (sug.changed) patch.vocabulary_suggestions = sug.next;
    if (tgt.changed) patch.target_vocabulary = tgt.next;
    if (Object.keys(patch).length === 0) continue;

    fixed += 1;
    console.log(`\n  ${row.id}  ${row.japanese}`);
    if (patch.inline_reading) console.log(`    inline_reading: "${inline}" -> "${newInline}"`);
    if (patch.reading_only) console.log(`    reading_only:   "${readingOnly}" -> "${newReadingOnly}"`);
    if (sug.changed) console.log(`    vocabulary_suggestions: ${sug.changed} entry(ies)`);
    if (tgt.changed) console.log(`    target_vocabulary: ${tgt.changed} entry(ies)`);

    if (apply) {
      const { error: updateError } = await supabase.from('sentences').update(patch).eq('id', row.id);
      if (updateError) throw new Error(`Failed to update sentence ${row.id}: ${updateError.message}`);
    }
  }

  console.log(`\nDone. ${fixed} sentence(s) ${apply ? 'fixed' : 'would be fixed'}.`);
  if (!apply) console.log('Dry run — nothing written. Re-run with --apply to write.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
