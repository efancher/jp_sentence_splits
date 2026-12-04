/**
 * Re-cut specific sentences' reference clips from the cached source audio at
 * hand-verified speech spans, leaving the sentence text untouched.
 *
 * Use when a run of adjacent clips is shifted against its transcript (e.g.
 * kimi33 sentences 526-529, 2026-12: the text order was right but every cut
 * landed one phrase early/late, so a clip played words belonging to its
 * neighbours). Find the true spans with pause-anchored forced alignment
 * (POST /source-audio/waveform for silence midpoints, then /align on each
 * pause-bounded chunk with its full text) — a single long unanchored /align
 * drifts, see docs/STATUS.md notes on per-sentence MFA.
 *
 * Each --span is `<sentenceId>:<speechStartMs>:<speechEndMs>` in absolute
 * source milliseconds. The span is widened by --margin ms (default 100) and
 * sent to `POST /source-audio/clip` with the sentence text, so the service's
 * boundary refinement snaps it back to the first/last spoken word. Dry-run
 * by default: previews are written to --out-dir (default /tmp/recut-preview)
 * so they can be transcribed/listened to before --apply.
 *
 * --apply writes a NEW `audio_refine_*` reference_audio row (new id + storage
 * path so devices re-fetch) and soft-deletes the old row, like
 * refine-reference-clip-boundaries.ts. The old row's alignment/manual trim
 * do not carry over: run "Precompute word audio alignment" for the book.
 *
 * Usage: npx tsx scripts/recut-reference-clips-to-spans.ts \
 *          --span sent_a:2707760:2714920 --span sent_b:2715108:2720570 [--margin 100] [--apply]
 */
import { mkdirSync, writeFileSync } from 'node:fs';

import { hashString } from '../src/lib/ids';
import { uploadReferenceClip } from './lib/referenceAudioStorage';
import { parseApplyFlag, requireAuthedUser } from './lib/scriptHelpers';
import { createScriptSupabaseClient } from './lib/scriptSupabaseClient';

const API_BASE = (process.env.MINING_API_BASE ??
  'https://codex-dev.tailfbd89c.ts.net/youtube-mining').replace(/\/+$/, '');

function args(argv: string[], name: string): string[] {
  const out: string[] = [];
  argv.forEach((a, i) => {
    if (a === name && argv[i + 1] !== undefined) out.push(argv[i + 1]!);
  });
  return out;
}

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
  const margin = Number(args(argv, '--margin')[0] ?? 100);
  const outDir = args(argv, '--out-dir')[0] ?? '/tmp/recut-preview';
  const specs = args(argv, '--span').map((s) => {
    const [sentenceId, start, end] = s.split(':');
    const startMs = Number(start);
    const endMs = Number(end);
    if (!sentenceId || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      throw new Error(`bad --span "${s}" (want sentenceId:startMs:endMs)`);
    }
    return { sentenceId, startMs, endMs };
  });
  if (specs.length === 0) throw new Error('at least one --span is required');
  mkdirSync(outDir, { recursive: true });

  const supabase = await createScriptSupabaseClient();
  const user = await requireAuthedUser(supabase);

  let failed = 0;
  for (const spec of specs) {
    const { data: rows, error } = await supabase
      .from('reference_audio')
      .select(
        'id, book_id, sentence_id, source_id, source_sentence_id, source_title, source_url, source_start_ms, source_end_ms, duration_ms',
      )
      .eq('sentence_id', spec.sentenceId)
      .is('deleted_at', null);
    if (error) throw error;
    if (!rows || rows.length !== 1) {
      console.log(`${spec.sentenceId}  SKIP: expected exactly 1 live reference_audio row, found ${rows?.length ?? 0}`);
      failed += 1;
      continue;
    }
    const old = rows[0]!;
    const { data: sent, error: sentErr } = await supabase
      .from('sentences')
      .select('japanese')
      .eq('id', spec.sentenceId)
      .single();
    if (sentErr) throw sentErr;
    const text = String(sent.japanese ?? '').trim();

    const resp = await postJson('/source-audio/clip', {
      url: old.source_url,
      cuts: [
        {
          startMs: Math.max(0, spec.startMs - margin),
          endMs: spec.endMs + margin,
          japanese: text,
        },
      ],
    });
    const clip = resp.clips?.[0];
    if (!clip?.audioBase64) {
      console.log(`${spec.sentenceId}  FAILED: no clip returned`);
      failed += 1;
      continue;
    }
    const info = clip.boundaryRefine as
      | { status: string; flags: string[]; shiftStartMs: number; shiftEndMs: number; reason?: string }
      | undefined;
    const bytes = Buffer.from(String(clip.audioBase64), 'base64');
    const file = `${outDir}/${spec.sentenceId}.m4a`;
    writeFileSync(file, bytes);
    console.log(
      `${spec.sentenceId}  ${text.slice(0, 24)}…\n` +
        `    old span ${old.source_start_ms}-${old.source_end_ms} (${old.duration_ms} ms)\n` +
        `    new speech ${clip.cutStartMs ?? '?'}-${clip.cutEndMs ?? '?'} (${clip.durationMs} ms), ` +
        `refine ${info?.status ?? 'n/a'}${info?.flags?.length ? ` [${info.flags.join(',')}]` : ''}` +
        `${info?.reason ? ` (${info.reason})` : ''}\n    preview ${file}`,
    );
    if (!apply) continue;

    const audioId = `audio_refine_${hashString(`${old.id}:span:${spec.startMs}:${spec.endMs}`)}`;
    const storagePath = `${user.id}/${old.book_id}/${audioId}.m4a`;
    const { error: upErr } = await uploadReferenceClip(supabase, storagePath, bytes, {
      contentType: String(clip.mimeType ?? 'audio/mp4'),
      upsert: true,
    });
    if (upErr) throw new Error(`upload ${storagePath}: ${upErr.message}`);
    const { error: insErr } = await supabase.from('reference_audio').upsert(
      {
        id: audioId,
        owner_id: user.id,
        book_id: old.book_id,
        sentence_id: old.sentence_id,
        source_id: old.source_id,
        source_sentence_id: old.source_sentence_id,
        source_title: old.source_title,
        source_url: old.source_url,
        storage_path: storagePath,
        mime_type: clip.mimeType ?? 'audio/mp4',
        duration_ms: clip.durationMs,
        size_bytes: bytes.length,
        source_start_ms: clip.cutStartMs ?? spec.startMs,
        source_end_ms: clip.cutEndMs ?? spec.endMs,
      },
      { onConflict: 'id' },
    );
    if (insErr) throw new Error(`insert ${audioId}: ${insErr.message}`);
    // Soft-delete, never raw DELETE: a hard delete emits no sync_event.
    const { error: delErr } = await supabase
      .from('reference_audio')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', old.id);
    if (delErr) throw new Error(`soft-delete ${old.id}: ${delErr.message}`);
    console.log(`    replaced ${old.id} -> ${audioId}`);
  }
  console.log(apply ? `\nDone (${failed} skipped/failed).` : '\nPreview only. Re-run with --apply to write.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
