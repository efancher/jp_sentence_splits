/**
 * Re-cut a book's OWN clip for sentences it shares with another book but only
 * plays the other book's recording (no reference_audio row stamped with its
 * book_id). The span comes from the book's own source reference on the
 * sentence (`source_references[].userNotes` "Video position: a–b seconds",
 * `cardId` prefixed with the book's source id) and the audio from the pristine
 * cached source via the mining API's `POST /source-audio/clip`.
 *
 * Writes a NEW `audio_book_*` row per (book, sentence) (deterministic id, so a
 * re-run upserts) and uploads the clip; nothing is deleted. Memberships whose
 * book has no recoverable span/URL are listed as skipped.
 *
 * When the sentence carries no reference for the book's source (merging kept
 * only the first import's), the span is inferred from the book's own order:
 * the gap between the previous and next sentence's clips (adjacent positions,
 * same chapter, same source). Gaps outside 200ms–8s are skipped. The cut is
 * sent with the sentence text so the service snaps it to the spoken words.
 *
 * Dry-run by default; --apply to write. --preview also cuts each clip (no
 * upload) into /tmp/recut-per-book for listening/transcribing. --book <id>
 * limits to one book.
 *
 * Usage: npx tsx scripts/recut-per-book-audio.ts [--apply] [--book <id>]
 */
import { mkdirSync, writeFileSync } from 'node:fs';

import { hashString } from '../src/lib/ids';
import { parseVideoSpanMs, sourceKeyOfCardId } from './lib/missingAudioPlan';
import { uploadReferenceClip } from './lib/referenceAudioStorage';
import { fetchAll, parseApplyFlag, requireAuthedUser } from './lib/scriptHelpers';
import { createScriptSupabaseClient } from './lib/scriptSupabaseClient';

const API_BASE = (process.env.MINING_API_BASE ??
  'https://codex-dev.tailfbd89c.ts.net/youtube-mining').replace(/\/+$/, '');
const MIN_CLIP_RATIO = 0.8;
const PREFIX = 'shadowing:';

type Row = Record<string, unknown>;

async function postJson(path: string, body: unknown): Promise<any> {
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

async function main() {
  const argv = process.argv.slice(2);
  const apply = parseApplyFlag(argv);
  const preview = argv.includes('--preview');
  const bookArg = argv.includes('--book') ? argv[argv.indexOf('--book') + 1] : undefined;
  const supabase = await createScriptSupabaseClient();
  const user = await requireAuthedUser(supabase);
  const live = (row: Row) => !row.deleted_at;

  const books = (await fetchAll(supabase, 'books', 'id, title, source_key, deleted_at', user.id, (r) => r)).filter(live);
  const sourceIdOfBook = new Map<string, string>();
  for (const b of books) {
    const key = String(b.source_key ?? '');
    if (key.startsWith(PREFIX)) sourceIdOfBook.set(String(b.id), key.slice(PREFIX.length));
  }
  const memberships = (
    await fetchAll(supabase, 'book_sentences', 'id, book_id, sentence_id, position, chapter_id, deleted_at', user.id, (r) => r)
  ).filter(live);
  const audio = (
    await fetchAll(supabase, 'reference_audio', 'id, sentence_id, source_id, source_url, source_title, book_id, source_start_ms, source_end_ms, deleted_at', user.id, (r) => r)
  ).filter(live);

  const booksOf = new Map<string, Set<string>>();
  for (const m of memberships) {
    const set = booksOf.get(String(m.sentence_id)) ?? new Set<string>();
    set.add(String(m.book_id));
    booksOf.set(String(m.sentence_id), set);
  }
  const hasOwn = new Set(audio.filter((a) => a.book_id).map((a) => `${a.book_id}:${a.sentence_id}`));
  const todo = memberships.filter((m) => {
    const sid = String(m.sentence_id);
    const bid = String(m.book_id);
    return (
      (booksOf.get(sid)?.size ?? 0) > 1 &&
      !hasOwn.has(`${bid}:${sid}`) &&
      (!bookArg || bid === bookArg)
    );
  });
  console.log(`${todo.length} shared-sentence membership(s) lack a clip of their own book.`);

  const sourceInfo = new Map<string, { url: string; title: string }>();
  for (const a of audio) {
    if (a.source_id && a.source_url) {
      sourceInfo.set(String(a.source_id), { url: String(a.source_url), title: String(a.source_title ?? '') });
    }
  }
  const sentences = new Map(
    (await fetchAll(supabase, 'sentences', 'id, japanese, source_references, deleted_at', user.id, (r) => r))
      .filter(live)
      .map((s) => [String(s.id), s]),
  );
  const titleOf = new Map(books.map((b) => [String(b.id), String(b.title)]));

  const membershipAt = new Map(
    memberships.map((x) => [`${x.book_id}:${x.chapter_id}:${x.position}`, x]),
  );
  const ownClip = (bookId: string, sentenceId: string) =>
    audio.find((a) => a.book_id === bookId && a.sentence_id === sentenceId && a.source_url);
  const neighborGap = (m: Row):
    | { ok: true; startMs: number; endMs: number; sourceId: string; url: string; title: string }
    | { ok: false; reason: string } => {
    const at = (offset: number) =>
      membershipAt.get(`${m.book_id}:${m.chapter_id}:${Number(m.position) + offset}`);
    const prevM = at(-1);
    const nextM = at(1);
    if (!prevM || !nextM) return { ok: false, reason: 'no adjacent sentences' };
    const prev = ownClip(String(m.book_id), String(prevM.sentence_id));
    const next = ownClip(String(m.book_id), String(nextM.sentence_id));
    if (!prev || !next) return { ok: false, reason: 'neighbour has no own-book clip' };
    if (prev.source_id !== next.source_id) return { ok: false, reason: 'neighbours from different sources' };
    const startMs = Number(prev.source_end_ms);
    const endMs = Number(next.source_start_ms);
    const gap = endMs - startMs;
    if (!Number.isFinite(gap) || gap < 200 || gap > 8000) return { ok: false, reason: `gap ${gap}ms out of range` };
    return {
      ok: true,
      startMs,
      endMs,
      sourceId: String(prev.source_id),
      url: String(prev.source_url),
      title: String(prev.source_title ?? ''),
    };
  };

  let done = 0;
  let skipped = 0;
  for (const m of todo) {
    const bookId = String(m.book_id);
    const s = sentences.get(String(m.sentence_id));
    const label = `${m.sentence_id} ${String(s?.japanese ?? '').slice(0, 20)} [${titleOf.get(bookId)}]`;
    const bookSource = sourceIdOfBook.get(bookId);
    const refs = ((s?.source_references as Row[] | null) ?? []).filter(
      (r) => bookSource && sourceKeyOfCardId(String(r.cardId ?? '')) === bookSource,
    );
    let ref = refs.find((r) => parseVideoSpanMs(String(r.userNotes ?? '')));
    let span = ref ? parseVideoSpanMs(String(ref.userNotes ?? '')) : null;
    let via = 'source reference';
    let useSource = bookSource;
    let info = bookSource ? sourceInfo.get(bookSource) : undefined;
    if (!span) {
      const gap = neighborGap(m);
      if (!gap.ok) {
        skipped += 1;
        console.log(`  skip  ${label} (${gap.reason})`);
        continue;
      }
      span = { startMs: gap.startMs, endMs: gap.endMs };
      useSource = gap.sourceId;
      info = { url: gap.url, title: gap.title };
      via = 'neighbour gap';
      ref = { cardId: `${gap.sourceId}:gap-${m.sentence_id}` };
    }
    if (!info || !useSource) {
      skipped += 1;
      console.log(`  skip  ${label} (no source URL)`);
      continue;
    }
    console.log(`  ${apply ? 'cut ' : 'would cut'} ${label}  ${span.startMs}-${span.endMs}ms (${via})`);
    if (!apply && !preview) continue;

    let clip: Row | undefined;
    try {
      clip = (
        await postJson('/source-audio/clip', {
          url: info.url,
          cuts: [{ startMs: span.startMs, endMs: span.endMs, japanese: String(s?.japanese ?? '') }],
        })
      ).clips?.[0];
    } catch (error) {
      console.log(`    FAILED: ${error instanceof Error ? error.message.slice(0, 160) : String(error)}`);
      continue;
    }
    if (!clip?.audioBase64 || !(Number(clip.durationMs) >= (span.endMs - span.startMs) * MIN_CLIP_RATIO)) {
      console.log(`    FAILED: clip missing or too short (${clip?.durationMs}ms)`);
      continue;
    }
    const bytes = Buffer.from(String(clip.audioBase64), 'base64');
    if (!apply) {
      mkdirSync('/tmp/recut-per-book', { recursive: true });
      const file = `/tmp/recut-per-book/${bookId.slice(5, 13)}-${m.sentence_id}.m4a`;
      writeFileSync(file, bytes);
      console.log(`    preview ${file} (${clip.durationMs}ms)`);
      continue;
    }
    const audioId = `audio_book_${hashString(`${bookId}:${useSource}:${m.sentence_id}`)}`;
    const storagePath = `${user.id}/${bookId}/${audioId}.m4a`;
    const { error: upErr } = await uploadReferenceClip(supabase, storagePath, bytes, {
      contentType: String(clip.mimeType ?? 'audio/mp4'),
      upsert: true,
    });
    if (upErr) throw new Error(`upload ${storagePath}: ${upErr.message}`);
    const { error } = await supabase.from('reference_audio').upsert(
      {
        id: audioId,
        owner_id: user.id,
        book_id: bookId,
        sentence_id: m.sentence_id,
        source_id: useSource,
        source_sentence_id: String(ref!.cardId).split(':')[1] ?? `book-${m.sentence_id}`,
        source_title: info.title,
        source_url: info.url,
        storage_path: storagePath,
        mime_type: clip.mimeType ?? 'audio/mp4',
        duration_ms: clip.durationMs,
        size_bytes: bytes.length,
        source_start_ms: clip.cutStartMs ?? span.startMs,
        source_end_ms: clip.cutEndMs ?? span.endMs,
      },
      { onConflict: 'id' },
    );
    if (error) throw new Error(`upsert reference_audio ${audioId}: ${error.message}`);
    done += 1;
  }
  console.log(
    apply
      ? `\nCut and uploaded ${done} clip(s); ${skipped} skipped.`
      : `\nDry run — ${todo.length - skipped} cuttable, ${skipped} skipped. Re-run with --apply to write.`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
