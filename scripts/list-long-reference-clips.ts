/**
 * Read-only: lists live reference clips that are much longer than their sentence's text suggests — the
 * signature of a clip whose source span covers speech the transcript doesn't (dropped text, a span spilling
 * into neighbours). Learners then hear / adjust a 20-30 s "sentence".
 *
 * Japanese speech runs roughly 150-250 ms per character with pauses; a clip over ~450 ms per character
 * (and over --min-ms) is suspicious. Also flags spans whose edges are whole seconds (rounded caption
 * timings) and spans that touch the previous/next clip of the same source (no gap = text missing OR a
 * merged cue).
 *
 * Usage: npx tsx scripts/list-long-reference-clips.ts [--book <bookId>] [--min-ms 12000] [--limit 60]
 */
import { fetchAll, requireAuthedUser } from './lib/scriptHelpers';
import { createScriptSupabaseClient } from './lib/scriptSupabaseClient';

type Row = Record<string, unknown>;

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const supabase = await createScriptSupabaseClient();
  const user = await requireAuthedUser(supabase);
  const all = (table: string, columns: string) => fetchAll<Row>(supabase, table, columns, user.id, (r) => r);
  const bookId = arg('--book');
  const minMs = Number(arg('--min-ms') ?? 12000);
  const limit = Number(arg('--limit') ?? 60);

  let sentenceFilter: Set<string> | null = null;
  if (bookId) {
    const members = await all('book_sentences', 'id, book_id, sentence_id');
    sentenceFilter = new Set(members.filter((m) => m.book_id === bookId).map((m) => String(m.sentence_id)));
  }

  const audio = await all('reference_audio', 'id, sentence_id, duration_ms, source_id, source_start_ms, source_end_ms');
  const clips = audio.filter((a) => a.source_start_ms != null && a.source_end_ms != null && (!sentenceFilter || sentenceFilter.has(String(a.sentence_id))));
  const sentences = await all('sentences', 'id, japanese');
  const text = new Map(sentences.map((s) => [String(s.id), String(s.japanese ?? '')]));

  const bySource = new Map<string, Row[]>();
  for (const c of clips) {
    const list = bySource.get(String(c.source_id)) ?? [];
    list.push(c);
    bySource.set(String(c.source_id), list);
  }
  const rows: Array<{ ms: number; msPerChar: number; flags: string[]; line: string }> = [];
  for (const list of bySource.values()) {
    list.sort((a, b) => Number(a.source_start_ms) - Number(b.source_start_ms));
    list.forEach((c, i) => {
      const jp = (text.get(String(c.sentence_id)) ?? '').replace(/[\s。、？！?!…「」]/g, '');
      const ms = Number(c.source_end_ms) - Number(c.source_start_ms);
      const msPerChar = jp.length ? ms / jp.length : Infinity;
      if (ms < minMs || msPerChar < 450) return;
      const flags: string[] = [];
      if (Number(c.source_start_ms) % 1000 === 0 && Number(c.source_end_ms) % 1000 === 0) flags.push('whole-second');
      const next = list[i + 1];
      if (next && Number(next.source_start_ms) === Number(c.source_end_ms)) flags.push('abuts-next');
      rows.push({
        ms,
        msPerChar,
        flags,
        line: `${String(c.sentence_id).padEnd(14)} ${String(c.source_start_ms).padStart(8)}-${String(c.source_end_ms).padEnd(8)} ${(ms / 1000).toFixed(1).padStart(5)}s ${String(jp.length).padStart(3)}ch ${Math.round(msPerChar).toString().padStart(5)}ms/ch ${flags.join(',').padEnd(22)} ${jp.slice(0, 24)}`,
      });
    });
  }
  rows.sort((a, b) => b.msPerChar - a.msPerChar);
  console.log(`${rows.length} clips ≥${minMs} ms and ≥450 ms/char (of ${clips.length} clips with source spans). Worst ${Math.min(limit, rows.length)}:`);
  for (const r of rows.slice(0, limit)) console.log(r.line);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
