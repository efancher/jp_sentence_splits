/**
 * Deferred assistant queue (docs/DEFERRED_ASSIST_QUEUE.md), client side. When this device cannot reach the box
 * (no Tailscale), the request is recorded in the cloud-only `assist_requests` table; the box worker
 * (scripts/assist-queue-worker.ts) runs it and stores the raw reply; this module applies finished replies through
 * the same save path a live run uses (`saveBookAssistExtras`), which only fills sentences still missing the extra.
 * Online only and never part of sync: with Supabase absent every function here is a no-op.
 */
import { pendingCount } from '../sync/queue';
import { getSupabase } from '../sync/supabaseClient';
import { PRODUCTION_PREP_VERSION } from './productionPrep';
import { planBookAssistExtras, saveBookAssistExtras, type BookExtrasRunSnapshot } from './bookAssistExtras';

export type AssistRequestKind = 'production_prep';
export type AssistRequestStatus = 'pending' | 'running' | 'done' | 'failed' | 'cancelled';

/** What a production-prep request carries: the snapshot to save against and the sentence text it was drafted for. */
export interface ProductionPrepPayload {
  bookId: string;
  snapshot: BookExtrasRunSnapshot;
  /** By handle; the box turns these into a `BookAssistRunSpec`. */
  sentences: { handle: number; japanese: string; translation: string }[];
  selection: Record<string, number[]>;
  version: number;
}

export interface AssistRequestRow {
  id: string;
  kind: AssistRequestKind;
  status: AssistRequestStatus;
  payload: ProductionPrepPayload;
  reply: { extraReplies?: Record<string, string> } | null;
  error: string | null;
  attempts: number;
  created_at: string;
}

export interface QueueSummary {
  queued: number;
  ready: number;
  failed: number;
}

/** Minimal slice of the supabase-js builder this module uses, so tests can inject a fake. */
export interface QueueClient {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  from(table: 'assist_requests'): any;
}

const COLUMNS = 'id, kind, status, payload, reply, error, attempts, created_at';

function client(override?: QueueClient): QueueClient | null {
  return override ?? (getSupabase() as QueueClient | null);
}

function newId(): string {
  return `ar_${crypto.randomUUID()}`;
}

export function productionPrepDedupeKey(bookId: string): string {
  return `prep:${bookId}:${PRODUCTION_PREP_VERSION}`;
}

/** Sentences of `bookId` missing prep or holding an older prep version, as a request payload; null when there is nothing to prepare. */
export async function buildProductionPrepPayload(bookId: string): Promise<ProductionPrepPayload | null> {
  const plan = await planBookAssistExtras(bookId);
  const { missing, outdated } = plan.kinds.production;
  const handles = [...new Set([...missing, ...outdated])].sort((a, b) => a - b);
  if (handles.length === 0) return null;
  return {
    bookId,
    snapshot: { bookId, sentenceIds: plan.sentences.map((s) => s.id), kinds: { production: { handles, replaceHandles: outdated } } },
    sentences: plan.sentences.map((s) => ({ handle: s.handle, japanese: s.japanese, translation: s.translation })),
    selection: { production: handles },
    version: PRODUCTION_PREP_VERSION,
  };
}

export type EnqueueResult = 'queued' | 'already-queued' | 'nothing-to-do' | 'unavailable';

/** Queue prep for every sentence of the book that lacks it. A duplicate open request is a no-op. */
export async function queueProductionPrep(bookId: string, override?: QueueClient): Promise<EnqueueResult> {
  const supabase = client(override);
  if (!supabase) return 'unavailable';
  const payload = await buildProductionPrepPayload(bookId);
  if (!payload) return 'nothing-to-do';
  const { error } = await supabase
    .from('assist_requests')
    .insert({ id: newId(), kind: 'production_prep', payload, dedupe_key: productionPrepDedupeKey(bookId) });
  if (!error) return 'queued';
  // 23505 = the unique open-request index: this or another device already queued it.
  if ((error as { code?: string }).code === '23505') return 'already-queued';
  throw new Error(error.message ?? 'Could not queue the request.');
}

export async function listAssistRequests(override?: QueueClient): Promise<AssistRequestRow[]> {
  const supabase = client(override);
  if (!supabase) return [];
  const { data, error } = await supabase.from('assist_requests').select(COLUMNS).order('created_at');
  if (error) throw new Error(error.message ?? 'Could not read the queue.');
  return (data ?? []) as AssistRequestRow[];
}

export function summarizeQueue(rows: readonly Pick<AssistRequestRow, 'status'>[]): QueueSummary {
  return {
    queued: rows.filter((r) => r.status === 'pending' || r.status === 'running').length,
    ready: rows.filter((r) => r.status === 'done').length,
    failed: rows.filter((r) => r.status === 'failed').length,
  };
}

/** Remove a request (a failed one the learner has seen, or a queued one they no longer want). */
export async function discardAssistRequest(id: string, override?: QueueClient): Promise<void> {
  const supabase = client(override);
  if (!supabase) return;
  const { error } = await supabase.from('assist_requests').delete().eq('id', id);
  if (error) throw new Error(error.message ?? 'Could not remove the request.');
}

export interface ApplyOutcome {
  id: string;
  bookId: string;
  /** Sentences prep was newly saved for. */
  saved: number;
  /** Sentences skipped because their text changed, or that already had prep. */
  skipped: number;
  problems: string[];
}

/**
 * Drop handles whose sentence is gone or whose Japanese/translation no longer matches what the box was shown, so a
 * reply drafted for old text is never attached to the edited sentence.
 */
export async function matchingSnapshot(
  payload: ProductionPrepPayload,
): Promise<{ snapshot: BookExtrasRunSnapshot | null; changed: number }> {
  const current = await planBookAssistExtras(payload.bookId);
  const byId = new Map(current.sentences.map((s) => [s.id, s]));
  const asked = new Map(payload.sentences.map((s) => [s.handle, s]));
  const kept: number[] = [];
  let changed = 0;
  for (const handle of payload.snapshot.kinds.production?.handles ?? []) {
    const id = payload.snapshot.sentenceIds[handle - 1];
    const now = id ? byId.get(id) : undefined;
    const then = asked.get(handle);
    if (now && then && now.japanese === then.japanese && now.translation === then.translation) kept.push(handle);
    else changed += 1;
  }
  if (kept.length === 0) return { snapshot: null, changed };
  const replace = new Set(payload.snapshot.kinds.production?.replaceHandles ?? []);
  const replaceHandles = kept.filter((handle) => replace.has(handle));
  return { snapshot: { ...payload.snapshot, kinds: { production: { handles: kept, replaceHandles } } }, changed };
}

/** Sentences written per save. Each rewrite of an already-synced extras row costs the sync push ~3 round trips. */
export const APPLY_SLICE_SIZE = 100;
/** Hold the next slice while more than this many mutations are still queued for sync. */
export const APPLY_PENDING_HIGH_WATER = 150;
/** Total time one apply run will wait on the sync queue before writing the remaining slices regardless. */
export const APPLY_MAX_WAIT_MS = 120_000;

export interface ApplyPacing {
  pending: () => Promise<number>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  sliceSize?: number;
}

const realPacing: ApplyPacing = {
  pending: pendingCount,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

/**
 * Applying thousands of replacement preps at once queued ~1,400 sentence_extras rewrites on a phone, and the sync push
 * (and every IndexedDB read the planner makes) crawled behind them. Slices are written only once the queue has drained
 * below the high-water mark; the wait is capped across the whole run so offline or signed-out devices still finish.
 */
function sliceSnapshot(snapshot: BookExtrasRunSnapshot, handles: number[]): BookExtrasRunSnapshot {
  const replace = new Set(snapshot.kinds.production?.replaceHandles ?? []);
  return { ...snapshot, kinds: { production: { handles, replaceHandles: handles.filter((h) => replace.has(h)) } } };
}

/**
 * Apply every finished request and delete it. Replies go through the same validators as a live run, so an invalid
 * one is rejected sentence by sentence (never half-applied). A request that throws is kept for the next attempt.
 */
export async function applyReadyRequests(override?: QueueClient, pacing: ApplyPacing = realPacing): Promise<ApplyOutcome[]> {
  const supabase = client(override);
  if (!supabase) return [];
  const rows = (await listAssistRequests(override)).filter((r) => r.status === 'done' && r.kind === 'production_prep');
  const outcomes: ApplyOutcome[] = [];
  const waitUntil = pacing.now() + APPLY_MAX_WAIT_MS;
  const letSyncCatchUp = async () => {
    while (pacing.now() < waitUntil && (await pacing.pending().catch(() => 0)) > APPLY_PENDING_HIGH_WATER) {
      await pacing.sleep(2_000);
    }
  };
  const sliceSize = pacing.sliceSize ?? APPLY_SLICE_SIZE;
  for (const row of rows) {
    const outcome: ApplyOutcome = { id: row.id, bookId: row.payload.bookId, saved: 0, skipped: 0, problems: [] };
    try {
      const { snapshot, changed } = await matchingSnapshot(row.payload);
      outcome.skipped += changed;
      const handles = snapshot?.kinds.production?.handles ?? [];
      for (let start = 0; snapshot && start < handles.length; start += sliceSize) {
        if (start > 0) await letSyncCatchUp();
        const slice = sliceSnapshot(snapshot, handles.slice(start, start + sliceSize));
        const result = await saveBookAssistExtras(slice, row.reply?.extraReplies ?? {});
        outcome.saved += result.saved.production ?? 0;
        outcome.skipped += result.keptExisting.production ?? 0;
        outcome.problems.push(...result.problems, ...result.rejections.map((r) => r.reason));
      }
      await discardAssistRequest(row.id, override);
    } catch (error) {
      outcome.problems.push(error instanceof Error ? error.message : String(error));
    }
    outcomes.push(outcome);
  }
  return outcomes;
}
