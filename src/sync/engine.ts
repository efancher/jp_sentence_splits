import type { EntityTable, Table } from 'dexie';

import { hasLocalStudyData } from './migration';
import { DEFAULT_SETTINGS, ensureSettings, getDb } from '../db/database';
import {
  bumpQueueRetry,
  dedupeQueueRows,
  ensureSyncMeta,
  listPendingMutations,
  putRecordMeta,
  recordMetaKey,
  syncedVersionOf,
  removeQueueItem,
  settlePushedItem,
  addConflict,
  updateSyncMeta,
  getRecordMeta,
  hasOpenConflict,
  listOpenConflicts,
  sweepNoopConflicts,
  APPEND_ONLY_ENTITIES,
} from './queue';
import {
  idColumnForEntity,
  remoteToAnalysis,
  remoteToBook,
  remoteToBookSentence,
  remoteToCardIssueReport,
  remoteToGrammarPattern,
  remoteToGrammarRelationship,
  remoteToImportBatch,
  remoteToInbox,
  remoteToKanji,
  remoteToNamedPodcastFeed,
  remoteToMiningImport,
  remoteToSentenceExtras,
  remoteToPitchDrillAttempt,
  remoteToReviewTroubleLog,
  remoteToSentenceLearningEvent,
  remoteToClauseQuestionFeedback,
  remoteToGlossDecision,
  remoteToPlannerSession,
  remoteToReferenceAudio,
  remoteToReview,
  remoteToSentence,
  remoteToSentenceGrammar,
  remoteToSentenceVocabulary,
  remoteToStudyItem,
  remoteToSyncIssueReport,
  remoteToChunkIssueReport,
  remoteToVocabularyConfusion,
  remoteToVocabularyItem,
  remoteToVocabularyKanji,
  toRemoteRow,
  remoteToSettings,
} from './mappers';
import {
  hydrateMissingReferenceAudio,
  hydrateReferenceAudioAfterCycle,
  noteAudioStub,
} from './audioSync';
import { getSupabase } from './supabaseClient';
import { conflictContentsMatch } from './conflictDiff';
import { syncLog } from './logger';
import { trackLocalMutation } from './track';
import {
  beginSyncCycle,
  endSyncCycle,
  notePullPage,
  notePushed,
  setPushPlan,
  setSyncStage,
} from './progress';
import {
  extractSyncedSettings,
  mergeSyncedSettings,
  SETTINGS_RECORD_ID,
} from '../lib/settingsSync';
import { RETIRED_SYNC_ENTITIES, type SyncEntity, type SyncQueueItem, type SyncRecordMeta } from './types';

const PULL_PAGE_SIZE = 500;
/** Rows per IndexedDB write transaction when applying a pull page (see applyRemoteEventsBatch). */
const PULL_WRITE_SLICE = 25;
/** Cap on `SyncMetaState.deferredPullEventIds` — past this, something is
 *  badly wrong and "Re-download everything from cloud" (Settings) is the
 *  real fix, so keep only the most recent ids rather than growing forever. */
const MAX_DEFERRED_PULL_EVENTS = 2000;
/** Chunk size for the `.in('id', …)` re-fetch of deferred events. */
const DEFERRED_FETCH_CHUNK = 200;
/** Ids per `.in(idCol, …)` request when fetching a pulled page's rows. */
const PULL_FETCH_CHUNK = 100;
const PULL_FETCH_CONCURRENCY = 4;

let syncInFlight: Promise<void> | null = null;

/** Where the running cycle is, for the stall watchdog and the diagnostics log. */
let syncStage = 'idle';

function enterStage(stage: string): void {
  syncStage = stage;
  setSyncStage(stage);
}
const SYNC_STALL_LOG_MS = 60_000;
/** A save-triggered cycle skips the pull if one finished this recently. */
const PULL_THROTTLE_MS = 20_000;
let lastPullAt = 0;

export async function runSyncCycle(options: { throttlePull?: boolean } = {}): Promise<void> {
  if (syncInFlight) return syncInFlight;
  syncInFlight = (async () => {
    beginSyncCycle();
    let cycleOk = true;
    // Log-only watchdog: says where a cycle is stuck without releasing the
    // in-flight guard (which would let two cycles push the same rows).
    const watchdog = setTimeout(() => {
      syncLog('warn', `Sync cycle still running after ${SYNC_STALL_LOG_MS / 1000}s`, 'SYNC_STALL', {
        stage: syncStage,
      });
    }, SYNC_STALL_LOG_MS);
    try {
      // Per-item push failures must surface as lastError. Previously they were
      // retried quietly while the cycle still cleared lastError, so the badge
      // stayed on "Pending N" forever (e.g. after a missing SQL migration).
      enterStage('push');
      const pushFailure = await pushMutations();
      // Local edits only need their push; conflicts are caught by the version
      // check there. During a burst of edits a pull per save is pure overhead.
      // Explicit syncs (button, reconnect, app load) always pull.
      if (options.throttlePull && Date.now() - lastPullAt < PULL_THROTTLE_MS) {
        enterStage('pull-skipped');
      } else {
        enterStage('pull');
        await pullChanges();
        lastPullAt = Date.now();
        await repairMissingBookMemberships().catch((error) => {
          syncLog('warn', 'Book-membership repair failed', 'MEMBERSHIP_REPAIR', {
            message: error instanceof Error ? error.message : String(error),
          });
        });
      }
      enterStage('sweep');
      const swept = await sweepNoopConflicts();
      if (swept > 0) {
        syncLog('debug', `Auto-resolved ${swept} stale no-diff conflict(s)`, 'CONFLICT_SWEEP');
      }
      enterStage('finish');
      // Best-effort, and deliberately NOT awaited: after a cleared cache this is
      // hundreds of downloads, and holding the cycle open kept the status on
      // "syncing" (and Sync now disabled) for minutes. Never fails the cycle.
      void hydrateReferenceAudioAfterCycle().catch((error) => {
        syncLog('warn', 'Reference-audio hydration failed', 'AUDIO_HYDRATE', {
          message: error instanceof Error ? error.message : String(error),
        });
      });
      await updateSyncMeta({
        lastSyncAt: new Date().toISOString(),
        lastError: pushFailure,
      });
    } catch (error) {
      cycleOk = false;
      const message = error instanceof Error ? error.message : String(error);
      syncLog('error', 'Sync cycle failed', 'SYNC_CYCLE', { message, stage: syncStage });
      await updateSyncMeta({ lastError: message });
    } finally {
      clearTimeout(watchdog);
      syncStage = 'idle';
      endSyncCycle(cycleOk);
      syncInFlight = null;
    }
  })();
  return syncInFlight;
}

/**
 * Push order: parents before the rows that reference them. Link-table RLS
 * (`vocabulary_kanji`, `sentence_vocabulary`, `sentence_grammar`, …) requires the
 * referenced rows to already exist server-side, and the queue is ordered by when
 * a row was *queued*, not by what depends on what — so a link queued before its
 * (re-queued) parent failed RLS and waited a whole cycle. Unlisted entities are
 * tier 1 (links, attachments). `sync_issue_reports` has no references and is the
 * channel for diagnosing a stuck queue, so it goes first (tier -1) instead of
 * waiting behind thousands of book_sentences rows.
 */
const PUSH_TIER: Partial<Record<SyncEntity, number>> = {
  sync_issue_reports: -1,
  books: 0,
  sentences: 0,
  kanji: 0,
  vocabulary_items: 0,
  grammar_patterns: 0,
  import_batches: 0,
  study_items: 2,
  reviews: 3,
  pitch_drill_attempts: 3,
  review_trouble_logs: 3,
  sentence_learning_events: 3,
  gloss_decisions: 3,
  clause_question_feedback: 3,
  card_issue_reports: 3,
};

/** Rows per bulk request — keeps each URL/body comfortably small. */
const PUSH_BATCH_SIZE = 50;

function pushTier(entity: SyncEntity): number {
  return PUSH_TIER[entity] ?? 1;
}

/**
 * Tier first, then grouped by entity (a tier's entities don't depend on each
 * other, and grouping is what lets same-table rows go out as one bulk request —
 * a queue interleaving items and kanji would otherwise never batch). Rows keep
 * their queued order within an entity. Exported for tests.
 */
export function sortForPush(items: readonly SyncQueueItem[]): SyncQueueItem[] {
  return [...items].sort(
    (a, b) =>
      pushTier(a.entity) - pushTier(b.entity) ||
      (a.entity < b.entity ? -1 : a.entity > b.entity ? 1 : 0),
  );
}

interface PushCtx {
  userId: string;
  failures: { count: number; first?: string };
  /** Set on a transport failure (timeout / offline): stop, leave the rest queued. */
  aborted?: string;
}

/** Network-level failures — the request never got a database verdict. */
function isTransportError(message: string): boolean {
  return /timed out|failed to fetch|networkerror|network request failed|load failed|aborted|fetch failed/i.test(
    message,
  );
}

const AUTHORED_CHECKS_REQUEUE_KEY = 'authoredChecksRequeued:v1';

/**
 * Meaning-choice and particle checks were saved without being queued for sync
 * (fixed 2026-10-02), so rows authored before then exist only on the device that
 * wrote them. Their record meta looks synced, so queue them once per device.
 */
async function requeueAuthoredChecksOnce(): Promise<void> {
  if (typeof localStorage === 'undefined' || localStorage.getItem(AUTHORED_CHECKS_REQUEUE_KEY)) return;
  const rows = await getDb().analyses.filter((a) => a.particleChecks != null || a.comprehensionCheck != null).toArray();
  for (const analysis of rows) {
    await trackLocalMutation({ entity: 'analyses', recordId: analysis.sentenceId, operation: 'upsert', payload: analysis });
  }
  localStorage.setItem(AUTHORED_CHECKS_REQUEUE_KEY, '1');
  if (rows.length > 0) syncLog('info', `Queued ${rows.length} analyses with authored checks`, 'REQUEUE_AUTHORED_CHECKS', { count: rows.length });
}

/** `" (sentences: 3, books: 1)"` — which entities a push cycle carries; empty for an empty queue. Exported for tests. */
export function describePending(items: readonly SyncQueueItem[]): string {
  if (items.length === 0) return '';
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.entity, (counts.get(item.entity) ?? 0) + 1);
  const parts = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([entity, n]) => `${entity}: ${n}`);
  const more = counts.size > 4 ? `, +${counts.size - 4} more` : '';
  return ` (${parts.join(', ')}${more})`;
}

/** Returns a short failure summary when any queue item could not be pushed. Exported for tests. */
export async function pushMutations(): Promise<string | undefined> {
  const supabase = getSupabase();
  if (!supabase) return undefined;
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const userId = session?.user?.id;
  if (!userId) return undefined;

  await requeueAuthoredChecksOnce();
  await requeueUnsyncedParents().catch((error) => {
    syncLog('warn', 'Unsynced-parent sweep failed', 'UNSYNCED_PARENTS_REQUEUED', {
      message: error instanceof Error ? error.message : String(error),
    });
  });
  const collapsed = await dedupeQueueRows();
  if (collapsed > 0) {
    syncLog('warn', `Collapsed ${collapsed} duplicate queue row(s)`, 'QUEUE_DEDUPE', { collapsed });
  }
  const pending = sortForPush(await listPendingMutations());
  syncLog('debug', `Pushing ${pending.length} mutations${describePending(pending)}`);
  setPushPlan(pending.length);

  const ctx: PushCtx = { userId, failures: { count: 0 } };

  // Walk the (tier-sorted) queue in runs of consecutive same-entity upserts;
  // each run goes out as bulk requests, everything else one row at a time.
  let i = 0;
  while (i < pending.length) {
    const item = pending[i]!;
    if (item.operation !== 'upsert') {
      await pushSingle(item, ctx);
      notePushed(1, item.entity);
      i += 1;
      continue;
    }
    let j = i;
    while (
      j < pending.length &&
      pending[j]!.operation === 'upsert' &&
      pending[j]!.entity === item.entity
    ) {
      j += 1;
    }
    const run = pending.slice(i, j);
    for (let k = 0; k < run.length; k += PUSH_BATCH_SIZE) {
      const batch = run.slice(k, k + PUSH_BATCH_SIZE);
      await pushUpsertBatch(batch, ctx);
      notePushed(batch.length, item.entity);
    }
    i = j;
  }

  const { count, first } = ctx.failures;
  if (!count || !first) return undefined;
  if (count === 1) return first;
  return `${first} (+${count - 1} more)`;
}

/** The original one-row path: full conflict / retry handling. */
async function pushSingle(item: SyncQueueItem, ctx: PushCtx): Promise<void> {
  if (ctx.aborted) return;
  try {
    await pushOne(item, ctx.userId);
    await settlePushedItem(item);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message === 'version_conflict') {
      if (LAST_WRITE_WINS_ENTITIES.has(item.entity)) {
        await forcePushOverwrite(item, ctx.userId);
      } else {
        if (await handlePushConflict(item, ctx.userId)) return;
      }
      await removeQueueItem(item.id);
      return;
    }
    syncLog('warn', 'Push failed', 'PUSH_FAIL', {
      entity: item.entity,
      recordId: item.recordId,
      message,
    });
    await bumpQueueRetry(item.id, message);
    ctx.failures.count += 1;
    ctx.failures.first ??= `${item.entity}: ${message}`;
    // Don't burn a full timeout on every remaining row of a dead connection.
    if (isTransportError(message)) ctx.aborted = message;
  }
}

/**
 * Pushes same-entity upserts with two bulk requests instead of two per row: one
 * `select … in (ids)` to find which already exist, and one multi-row `insert`
 * for the ones that don't. Rows that already exist (real version checks) and any
 * insert the server rejects go through `pushSingle`, so conflict handling, dedupe
 * adoption and RLS self-heal are unchanged. A rejected bulk insert is atomic, so
 * it is bisected to isolate the offending row rather than retried row by row.
 */
async function pushUpsertBatch(items: SyncQueueItem[], ctx: PushCtx): Promise<void> {
  if (ctx.aborted) return;
  if (items.length === 1) return pushSingle(items[0]!, ctx);
  const supabase = getSupabase();
  if (!supabase) return;
  const entity = items[0]!.entity;
  const idCol = idColumnForEntity(entity);

  const { data: existingRows, error: readError } = await supabase
    .from(entity)
    .select(idCol)
    .in(idCol, items.map((item) => item.recordId));
  if (readError) {
    if (isTransportError(readError.message)) {
      ctx.aborted = readError.message;
      await failBatch(items, readError.message, ctx);
      return;
    }
    for (const item of items) await pushSingle(item, ctx);
    return;
  }
  const existingIds = new Set(
    ((existingRows ?? []) as unknown as Record<string, unknown>[]).map((row) => String(row[idCol])),
  );
  const fresh: SyncQueueItem[] = [];
  const existing: SyncQueueItem[] = [];
  for (const item of items) {
    if (existingIds.has(item.recordId)) existing.push(item);
    else fresh.push(item);
  }
  await pushSinglesConcurrently(existing, ctx);
  await insertBisecting(fresh, ctx);
}

/** In-flight `pushSingle` calls per batch of already-existing rows. */
const EXISTING_PUSH_CONCURRENCY = 6;

/**
 * Existing rows need a per-row version check and update (a bulk upsert would
 * skip the optimistic lock), which is ~3 sequential round trips each. Running a
 * few at once keeps the same conflict handling but stops a few hundred queued
 * rewrites (e.g. upgraded walkthroughs) from outlasting a phone's cycle. Each
 * item is independent: different record, own queue row.
 */
async function pushSinglesConcurrently(items: SyncQueueItem[], ctx: PushCtx): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length && !ctx.aborted) {
      await pushSingle(items[next++]!, ctx);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(EXISTING_PUSH_CONCURRENCY, items.length) }, worker),
  );
}

async function failBatch(items: SyncQueueItem[], message: string, ctx: PushCtx): Promise<void> {
  for (const item of items) {
    syncLog('warn', 'Push failed', 'PUSH_FAIL', { entity: item.entity, recordId: item.recordId, message });
    await bumpQueueRetry(item.id, message);
  }
  ctx.failures.count += items.length;
  ctx.failures.first ??= `${items[0]!.entity}: ${message}`;
}

async function insertBisecting(items: SyncQueueItem[], ctx: PushCtx): Promise<void> {
  if (items.length === 0 || ctx.aborted) return;
  if (items.length === 1) return pushSingle(items[0]!, ctx);
  const supabase = getSupabase();
  if (!supabase) return;

  const rows: Record<string, unknown>[] = [];
  const versions: number[] = [];
  for (const item of items) {
    const localVersion = (await getRecordMeta(item.entity, item.recordId))?.version ?? 1;
    versions.push(localVersion);
    rows.push(toRemoteRow(item.entity, item.payload, ctx.userId, localVersion));
  }

  const { error } = await supabase.from(items[0]!.entity).insert(rows);
  if (error) {
    // Only a database verdict (it has a Postgres/PostgREST code) says a row is
    // bad; a transport failure would just time out again on every half.
    if (!error.code || isTransportError(error.message)) {
      ctx.aborted = error.message;
      await failBatch(items, error.message, ctx);
      return;
    }
    const mid = Math.ceil(items.length / 2);
    await insertBisecting(items.slice(0, mid), ctx);
    await insertBisecting(items.slice(mid), ctx);
    return;
  }
  for (let k = 0; k < items.length; k += 1) {
    const item = items[k]!;
    const written = Number((rows[k] as { version?: number }).version ?? versions[k]);
    await acknowledgeSyncedVersion(item.entity, item.recordId, written);
    await settlePushedItem(item);
  }
}

async function acknowledgeSyncedVersion(
  entity: SyncEntity,
  recordId: string,
  version: number,
): Promise<void> {
  await putRecordMeta({
    entity,
    recordId,
    version,
    syncedVersion: version,
    updatedAt: new Date().toISOString(),
  });
}

async function pushOne(item: SyncQueueItem, userId: string): Promise<void> {
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase not configured');

  const table = item.entity;
  const idCol = idColumnForEntity(item.entity);

  if (item.operation === 'delete') {
    const { data: existing, error: readError } = await supabase
      .from(table)
      .select('version,deleted_at')
      .eq(idCol, item.recordId)
      .maybeSingle();
    if (readError) throw new Error(readError.message);
    if (!existing) {
      return;
    }
    // Already tombstoned: the delete is done whoever did it. Typically the
    // server's sentences cascade trigger soft-deleted this book_sentences /
    // reference_audio child (bumping its version) when the parent sentence's
    // delete, pushed earlier in the same cycle, landed — the lock below would
    // then misreport it as a conflict (2026-11-08, merging two sentences).
    if ((existing as { deleted_at?: string | null }).deleted_at != null) {
      const version = Number(existing.version);
      await putRecordMeta({
        entity: item.entity,
        recordId: item.recordId,
        version,
        syncedVersion: version,
        deletedAt: (existing as { deleted_at: string }).deleted_at,
        updatedAt: new Date().toISOString(),
      });
      return;
    }
    if (
      item.expectedVersion != null &&
      Number(existing.version) !== item.expectedVersion
    ) {
      throw new Error('version_conflict');
    }
    const { data: deleted, error } = await supabase
      .from(table)
      .update({
        deleted_at: new Date().toISOString(),
        last_modified_by: userId,
      })
      .eq(idCol, item.recordId)
      .eq('version', existing.version)
      .select('version');
    if (error) throw new Error(error.message);
    if (!deleted?.length) {
      throw new Error('version_conflict');
    }
    const nextVersion = Number(existing.version) + 1;
    await putRecordMeta({
      entity: item.entity,
      recordId: item.recordId,
      version: nextVersion,
      syncedVersion: nextVersion,
      deletedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    return;
  }

  const localVersion = (await getRecordMeta(item.entity, item.recordId))
    ?.version ?? 1;
  const row = toRemoteRow(item.entity, item.payload, userId, localVersion);

  const getOrCreate = isGetOrCreateEntity(item.entity) ? item.entity : null;
  const { data: existing, error: readError } = await supabase
    .from(table)
    .select((getOrCreate ? 'version,deleted_at' : 'version') as 'version')
    .eq(idCol, item.recordId)
    .maybeSingle();
  if (readError) throw new Error(readError.message);

  if (!existing) {
    const { error } = await supabase.from(table).insert(row);
    if (error) {
      if (
        error.code === '23505' &&
        isDedupEntity(item.entity) &&
        (await adoptRemoteDuplicate(item.entity, item.recordId, row))
      ) {
        return;
      }
      if (
        error.code === '23505' &&
        item.entity === 'book_sentences' &&
        (await adoptRemoteBookSentence(item.recordId, row))
      ) {
        return;
      }
      if (error.code === '42501') {
        if (await pruneOrphanedGrammarLink(item)) return;
        await requeueMissingPattern(item);
      }
      if (error.code === '23503' && error.message.includes('sentence_id_fkey')) {
        if (await healMissingSentenceParent(item)) return;
      }
      throw new Error(error.message);
    }
    const writtenVersion = Number(
      (row as { version?: number }).version ?? localVersion,
    );
    await acknowledgeSyncedVersion(
      item.entity,
      item.recordId,
      writtenVersion,
    );
    return;
  }

  // Same id, first push: another device minted the identical get-or-create row
  // (ids are derived from the natural key). It is never-overwritten content, so
  // take the server's copy rather than clobbering it with this device's initial
  // payload. A soft-deleted remote row is a tombstone for a re-created word:
  // fall through and resurrect it with the update below.
  if (
    getOrCreate &&
    item.expectedVersion == null &&
    (existing as { deleted_at?: string | null }).deleted_at == null
  ) {
    if (await adoptSameIdRemote(getOrCreate, item.recordId)) return;
  }

  // Append-only rows have no update policy: the cloud already holds this event
  // (an earlier push of it landed), so adopt its version instead of updating.
  if (APPEND_ONLY_ENTITIES.has(item.entity)) {
    await acknowledgeSyncedVersion(item.entity, item.recordId, Number(existing.version));
    return;
  }

  if (
    item.expectedVersion != null &&
    Number(existing.version) !== item.expectedVersion
  ) {
    throw new Error('version_conflict');
  }

  const nextVersion = Number(existing.version) + 1;
  const { data: updated, error } = await supabase
    .from(table)
    .update({ ...row, version: nextVersion })
    .eq(idCol, item.recordId)
    .eq('version', existing.version)
    .select('version');
  if (error) {
    // The server has this id too, but in another book/chapter (a merge moved the
    // row here locally; reported 2026-11-06 for a standalone episode book merged
    // into its series), and moving it collides with the row another device
    // already made for this book+chapter+sentence. Take that row, then tombstone
    // the stale server copy so it doesn't linger as a live row in the old book.
    if (
      error.code === '23505' &&
      item.entity === 'book_sentences' &&
      (await adoptRemoteBookSentence(item.recordId, row))
    ) {
      const { enqueueMutation } = await import('./queue');
      await enqueueMutation({
        entity: 'book_sentences',
        recordId: item.recordId,
        operation: 'delete',
        expectedVersion: null,
        payload: null,
      });
      return;
    }
    throw new Error(error.message);
  }
  if (!updated?.length) {
    throw new Error('version_conflict');
  }

  await acknowledgeSyncedVersion(item.entity, item.recordId, nextVersion);
}

/**
 * A `sentence_grammar` / `grammar_relationships` row whose pattern id no longer
 * exists **locally** can never be pushed: the server's row-level security
 * requires the referenced pattern to exist and be owned by the user, and a
 * pattern that is gone from this device (its duplicate was adopted away, or it
 * was deleted) has no row to push either. It retried forever — 70 times on a
 * laptop, 2026-09-19 — behind a status stuck on "conflict". Since the insert
 * itself failed (`!existing` above), the record never existed on the server, so
 * dropping the local orphan and its queue rows needs no tombstone. Only fires
 * when the pattern is *absent locally*: a merely-not-yet-pushed local pattern
 * (present in Dexie, queued behind) is left to push normally.
 */
async function pruneOrphanedGrammarLink(item: SyncQueueItem): Promise<boolean> {
  const db = getDb();
  const payload = (item.payload ?? {}) as Record<string, unknown>;
  let patternIds: string[];
  if (item.entity === 'sentence_grammar') {
    patternIds = [String(payload.grammarPatternId ?? '')];
  } else if (item.entity === 'grammar_relationships') {
    patternIds = [String(payload.patternAId ?? ''), String(payload.patternBId ?? '')];
  } else {
    return false;
  }
  const present = await Promise.all(
    patternIds.map(async (id) => !!id && (await db.grammarPatterns.get(id)) != null),
  );
  if (present.every(Boolean)) return false;

  await db.transaction(
    'rw',
    [db.sentenceGrammar, db.grammarRelationships, db.syncQueue, db.syncRecordMeta],
    async () => {
      if (item.entity === 'sentence_grammar') await db.sentenceGrammar.delete(item.recordId);
      else await db.grammarRelationships.delete(item.recordId);
      await db.syncRecordMeta.delete(recordMetaKey(item.entity, item.recordId));
      // every queue row for the record, twins included
      await db.syncQueue.where('[entity+recordId]').equals([item.entity, item.recordId]).delete();
    },
  );
  syncLog('warn', 'Dropped an orphaned grammar link (its pattern no longer exists)', 'ORPHAN_PRUNED', {
    entity: item.entity,
    recordId: item.recordId,
    patternIds,
  });
  return true;
}

/**
 * The other half of the orphaned-link case: the pattern a queued link points at
 * *is* still in Dexie, but it isn't on the server and nothing is queued to push
 * it (its queue row was lost), so the link would wait forever on a push that is
 * never attempted. Re-queue the pattern. Its insert then either succeeds or hits
 * the natural-key index and is adopted by `adoptRemoteDuplicate`. The link still
 * fails this cycle and goes through on a later one.
 */
async function requeueMissingPattern(item: SyncQueueItem): Promise<void> {
  if (item.entity !== 'sentence_grammar') return;
  const supabase = getSupabase();
  if (!supabase) return;
  const db = getDb();
  const patternId = String((item.payload as { grammarPatternId?: string } | undefined)?.grammarPatternId ?? '');
  if (!patternId) return;
  const local = await db.grammarPatterns.get(patternId);
  if (!local) return;
  const alreadyQueued = await db.syncQueue
    .where('[entity+recordId]')
    .equals(['grammar_patterns', patternId])
    .count();
  if (alreadyQueued > 0) return;
  const { data: remote } = await supabase.from('grammar_patterns').select('id').eq('id', patternId).maybeSingle();
  if (remote) return; // it's on the server, so the failure is about something else
  const { enqueueMutation } = await import('./queue');
  await enqueueMutation({
    entity: 'grammar_patterns',
    recordId: patternId,
    operation: 'upsert',
    expectedVersion: null,
    payload: local,
  });
  syncLog('warn', 'Re-queued a grammar pattern that a queued link needs but nothing was pushing', 'PATTERN_REQUEUED', {
    patternId,
    linkId: item.recordId,
  });
}

/** The sentence id a sentence-child queue row points at, if it has one. */
function sentenceIdOfChild(item: SyncQueueItem): string | null {
  const payload = (item.payload ?? {}) as { sentenceId?: unknown };
  switch (item.entity) {
    case 'book_sentences':
    case 'reference_audio':
    case 'sentence_vocabulary':
    case 'sentence_grammar':
      return typeof payload.sentenceId === 'string' && payload.sentenceId ? payload.sentenceId : null;
    case 'analyses':
    case 'inbox':
      return item.recordId;
    default:
      return null;
  }
}

/**
 * A sentence child (book_sentences, reference_audio, …) failed its
 * `sentence_id_fkey`: the sentence isn't on the server. Two causes, two fixes:
 *
 * - The sentence is still in Dexie but nothing is queued to push it — its enqueue
 *   was lost (local writes commit first, queue rows follow in separate steps, so
 *   an iOS suspend between them strands the rest). Re-queue it; the child goes
 *   through on a later cycle. Nothing is lost.
 * - The sentence is gone locally (deleted/merged before it ever synced, so the
 *   delete was a no-op server-side). The child can never push: drop its *queue
 *   rows only*. The local rows are left alone — a reference_audio row carries the
 *   clip blob, and deleting that automatically isn't worth the risk.
 *
 * A sentence that is merely queued behind (tier 0 pushes before its children) is
 * left to push normally. Returns true when the queue row was dropped.
 */
async function healMissingSentenceParent(item: SyncQueueItem): Promise<boolean> {
  const sentenceId = sentenceIdOfChild(item);
  if (!sentenceId) return false;
  const db = getDb();
  const queued = await db.syncQueue
    .where('[entity+recordId]')
    .equals(['sentences', sentenceId])
    .count();
  if (queued > 0) return false;

  const local = await db.sentences.get(sentenceId);
  if (local) {
    const supabase = getSupabase();
    if (!supabase) return false;
    const { data: remote } = await supabase.from('sentences').select('id').eq('id', sentenceId).maybeSingle();
    if (remote) return false; // it's on the server, so the failure is about something else
    const { enqueueMutation } = await import('./queue');
    await enqueueMutation({
      entity: 'sentences',
      recordId: sentenceId,
      operation: 'upsert',
      expectedVersion: null,
      payload: local,
    });
    syncLog('warn', 'Re-queued a sentence that queued children need but nothing was pushing', 'SENTENCE_REQUEUED', {
      sentenceId,
      childEntity: item.entity,
      childId: item.recordId,
    });
    return false;
  }

  await db.syncQueue.where('[entity+recordId]').equals([item.entity, item.recordId]).delete();
  syncLog('warn', 'Dropped a queued row whose sentence no longer exists', 'ORPHAN_QUEUE_DROPPED', {
    sentenceId,
    entity: item.entity,
    recordId: item.recordId,
  });
  return true;
}

let unsyncedParentsSwept = false;

/** Test hook: the sweep runs once per module instance. */
export function resetUnsyncedParentsSweepForTests(): void {
  unsyncedParentsSwept = false;
}

/**
 * Once per app session: local books/sentences that were never acknowledged by the
 * cloud and have nothing queued lost their enqueue (see healMissingSentenceParent).
 * Queue them so their children can push. Skipped when the user chose to keep this
 * device's data local-only, and before the first-login migration choice is made.
 */
export async function requeueUnsyncedParents(): Promise<number> {
  if (unsyncedParentsSwept) return 0;
  const meta = await ensureSyncMeta();
  if (meta.migrationChoice === 'keep_local' || meta.migrationChoice === 'skipped') return 0;
  if (!meta.migrationChoice && !meta.lastSyncAt) return 0;
  unsyncedParentsSwept = true;

  const db = getDb();
  const { enqueueMutation } = await import('./queue');
  let requeued = 0;
  const sweeps: Array<{ entity: 'books' | 'sentences'; table: typeof db.books | typeof db.sentences }> = [
    { entity: 'books', table: db.books },
    { entity: 'sentences', table: db.sentences },
  ];
  for (const { entity, table } of sweeps) {
    const ids = (await table.toCollection().primaryKeys()) as string[];
    const metas = await db.syncRecordMeta.bulkGet(ids.map((id) => recordMetaKey(entity, id)));
    const queuedIds = new Set(
      (await db.syncQueue.where('entity').equals(entity).toArray()).map((row) => row.recordId),
    );
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i]!;
      const recordMeta = metas[i];
      if (queuedIds.has(id)) continue;
      // Acknowledged by the cloud at least once (or pulled from it): not lost.
      if (recordMeta && (syncedVersionOf(recordMeta) ?? 0) > 0) continue;
      const local = await table.get(id);
      if (!local) continue;
      await enqueueMutation({ entity, recordId: id, operation: 'upsert', expectedVersion: null, payload: local });
      requeued += 1;
    }
  }
  if (requeued > 0) {
    syncLog('warn', `Re-queued ${requeued} local book/sentence row(s) that were never pushed`, 'UNSYNCED_PARENTS_REQUEUED', {
      count: requeued,
    });
  }
  return requeued;
}

type DedupEntity =
  | 'kanji'
  | 'vocabulary_items'
  | 'grammar_patterns'
  | 'sentence_grammar'
  | 'grammar_relationships'
  | 'study_items';

const DEDUP_ENTITIES = new Set<SyncEntity>([
  'kanji',
  'vocabulary_items',
  'grammar_patterns',
  'sentence_grammar',
  'grammar_relationships',
  'study_items',
]);

function isDedupEntity(entity: SyncEntity): entity is DedupEntity {
  return DEDUP_ENTITIES.has(entity);
}

/**
 * Entities whose ids are derived from their natural key (`mintGetOrCreateId`
 * in repository.ts): the dedup entities plus `vocabulary_kanji`, whose id comes
 * from its (deterministic) vocabulary item + position. `study_items` is the
 * odd one out here — its id is a random UUID (`ensureStudyItem`), not
 * natural-key-derived, so the "same id, first push" dance in
 * `adoptSameIdRemote` below essentially never fires for it. It still needs to
 * be a `GetOrCreateEntity`/`DedupEntity` for `adoptRemoteDuplicate`: two
 * devices can lazily mint a study item for the same (subject, activity) with
 * *different* random ids before either has synced, and Postgres enforces the
 * one-per-subject-per-activity natural key itself (`study_items_uidx`), so
 * the second insert hits 23505 exactly like the deterministic-id entities do.
 */
type GetOrCreateEntity = DedupEntity | 'vocabulary_kanji';

function isGetOrCreateEntity(entity: SyncEntity): entity is GetOrCreateEntity {
  return DEDUP_ENTITIES.has(entity) || entity === 'vocabulary_kanji';
}

/**
 * Replaces the local copy of a get-or-create row with the server's, for a row
 * both devices minted with the same (deterministic) id. Returns false when the
 * server row can't be read, leaving the normal push path to run.
 */
async function adoptSameIdRemote(entity: GetOrCreateEntity, recordId: string): Promise<boolean> {
  const supabase = getSupabase();
  if (!supabase) return false;
  const { data: remote, error } = await supabase
    .from(entity)
    .select('*')
    .eq('id', recordId)
    .is('deleted_at', null)
    .maybeSingle();
  if (error || !remote) return false;

  const db = getDb();
  const version = Number((remote as { version?: number }).version ?? 1);
  await db.transaction('rw', [db.kanji, db.vocabularyItems, db.vocabularyKanji, db.grammarPatterns, db.sentenceGrammar, db.grammarRelationships, db.studyItems, db.syncRecordMeta], async () => {
    const row = remote as Record<string, unknown>;
    switch (entity) {
      case 'kanji':
        await db.kanji.put(remoteToKanji(row));
        break;
      case 'vocabulary_items':
        await db.vocabularyItems.put(remoteToVocabularyItem(row));
        break;
      case 'vocabulary_kanji':
        await db.vocabularyKanji.put(remoteToVocabularyKanji(row));
        break;
      case 'grammar_patterns':
        await db.grammarPatterns.put(remoteToGrammarPattern(row));
        break;
      case 'sentence_grammar':
        await db.sentenceGrammar.put(remoteToSentenceGrammar(row));
        break;
      case 'grammar_relationships':
        await db.grammarRelationships.put(remoteToGrammarRelationship(row));
        break;
      case 'study_items':
        await db.studyItems.put(remoteToStudyItem(row));
        break;
    }
    await putRecordMeta({
      entity,
      recordId,
      version,
      syncedVersion: version,
      updatedAt: new Date().toISOString(),
    });
  });
  syncLog('info', 'Adopted the remote copy of a row both devices created', 'SAME_ID_ADOPT', {
    entity,
    recordId,
  });
  return true;
}

/**
 * These entities are get-or-create, deduped locally by a natural key —
 * `kanji` (character), `vocabulary_items` (expression+reading; repository.ts's
 * ensureKanji/ensureVocabularyItem), `grammar_patterns` (normalized_key;
 * ensureGrammarPattern), and the two grammar link tables (`sentence_grammar`
 * by sentence+pattern, `grammar_relationships` by pair+type). If a device's
 * local cache missed a row that already exists remotely (a stale cursor, or —
 * the 2026-09-19 case — a laptop that hadn't synced since the previous day
 * while another device created the same grammar patterns), get-or-create
 * mints a duplicate with a fresh local id, and its insert hits the remote
 * natural-key unique index (23505) instead of the id-based version_conflict
 * path. That failure is permanent (the insert can never succeed) and it blocked
 * the whole queue behind it ("10 pending", status stuck on "conflict").
 * Recover by adopting the existing remote row's id in place of retrying.
 * Exported for unit tests (with a faked Supabase client) to pin the lookup columns.
 */
export async function adoptRemoteDuplicate(
  entity: DedupEntity,
  localId: string,
  row: Record<string, unknown>,
): Promise<boolean> {
  const supabase = getSupabase();
  if (!supabase) return false;
  const query = supabase.from(entity).select('*').is('deleted_at', null);
  let lookup;
  switch (entity) {
    case 'kanji':
      lookup = query.eq('character', row.character as string);
      break;
    case 'vocabulary_items':
      lookup = query.eq('expression', row.expression as string).eq('reading', row.reading as string);
      break;
    case 'grammar_patterns':
      lookup = query.eq('normalized_key', row.normalized_key as string);
      break;
    case 'sentence_grammar':
      lookup = query
        .eq('sentence_id', row.sentence_id as string)
        .eq('grammar_pattern_id', row.grammar_pattern_id as string);
      break;
    case 'grammar_relationships':
      lookup = query
        .eq('pattern_a_id', row.pattern_a_id as string)
        .eq('pattern_b_id', row.pattern_b_id as string)
        .eq('relationship_type', row.relationship_type as string);
      break;
    case 'study_items':
      lookup = query
        .eq('subject_type', row.subject_type as string)
        .eq('subject_id', row.subject_id as string)
        .eq('activity_type', row.activity_type as string);
      break;
  }
  const { data: remote, error } = await lookup.maybeSingle();
  // A remote row with our own id would have taken the update path, not this one.
  if (error || !remote || String(remote.id) === localId) return false;

  await remapDuplicateEntityId(entity, localId, remote as Record<string, unknown>);
  syncLog('warn', 'Adopted remote row for duplicate get-or-create insert', 'DEDUP_ADOPT', {
    entity,
    localId,
    remoteId: String(remote.id),
  });
  return true;
}

/**
 * A book membership row whose (book, chapter, sentence) — or (book, sentence)
 * for a chapterless row — is already on the server under a different id. Two
 * devices attached the same sentence to the same chapter before either had
 * pulled the other's row (reported 2026-11-06: a phone's quick import against
 * a row another device had pushed 40 minutes earlier), so the insert hits
 * `book_sentences_book_chapter_sentence_uidx` (23505) on every retry and the
 * failure aborted the whole `book_sentences` push. Nothing references a
 * membership row by id, so adopting is just: drop the local twin, take the
 * server's row, and let the queue row settle. Exported for unit tests.
 */
export async function adoptRemoteBookSentence(
  localId: string,
  row: Record<string, unknown>,
): Promise<boolean> {
  const supabase = getSupabase();
  if (!supabase) return false;
  let query = supabase
    .from('book_sentences')
    .select('*')
    .is('deleted_at', null)
    .eq('book_id', row.book_id as string)
    .eq('sentence_id', row.sentence_id as string);
  query = row.chapter_id ? query.eq('chapter_id', row.chapter_id as string) : query.is('chapter_id', null);
  const { data: remote, error } = await query.maybeSingle();
  if (error || !remote || String(remote.id) === localId) return false;

  const db = getDb();
  const remoteId = String(remote.id);
  const version = Number(remote.version ?? 1);
  await db.transaction('rw', [db.bookSentences, db.syncQueue, db.syncRecordMeta], async () => {
    await db.bookSentences.delete(localId);
    // every queued push for the abandoned id, so a later edit can't resurrect it
    await db.syncQueue.where('[entity+recordId]').equals(['book_sentences', localId]).delete();
    await db.bookSentences.put(remoteToBookSentence(remote as Record<string, unknown>));
    await db.syncRecordMeta.delete(recordMetaKey('book_sentences', localId));
    await putRecordMeta({
      entity: 'book_sentences',
      recordId: remoteId,
      version,
      syncedVersion: version,
      updatedAt: String(remote.updated_at ?? new Date().toISOString()),
    });
  });
  syncLog('warn', 'Adopted remote book membership for a duplicate insert', 'DEDUP_ADOPT', {
    entity: 'book_sentences',
    localId,
    remoteId,
  });
  return true;
}

/**
 * Rewrites a local get-or-create row (and every local link that references
 * it) from `localId` to the id of the already-existing remote row. Exported
 * for unit tests, since the network lookup in adoptRemoteDuplicate isn't
 * testable without a Supabase-mocking harness (this file's existing
 * boundary — see shouldApplyRemoteEvent).
 */
export async function remapDuplicateEntityId(
  entity: DedupEntity,
  oldId: string,
  remoteRow: Record<string, unknown>,
): Promise<void> {
  const db = getDb();
  const newId = String(remoteRow.id);
  const remoteVersion = Number(remoteRow.version ?? 1);
  const now = new Date().toISOString();

  await db.transaction(
    'rw',
    [
      db.kanji,
      db.vocabularyItems,
      db.vocabularyKanji,
      db.sentenceVocabulary,
      db.grammarPatterns,
      db.sentenceGrammar,
      db.grammarRelationships,
      db.studyItems,
      db.reviews,
      db.cardIssueReports,
      db.syncQueue,
      db.syncRecordMeta,
    ],
    async () => {
      switch (entity) {
        case 'kanji':
          await db.kanji.delete(oldId);
          await db.kanji.put(remoteToKanji(remoteRow));
          break;
        case 'vocabulary_items':
          await db.vocabularyItems.delete(oldId);
          await db.vocabularyItems.put(remoteToVocabularyItem(remoteRow));
          break;
        case 'grammar_patterns':
          await db.grammarPatterns.delete(oldId);
          await db.grammarPatterns.put(remoteToGrammarPattern(remoteRow));
          break;
        case 'sentence_grammar':
          await db.sentenceGrammar.delete(oldId);
          await db.sentenceGrammar.put(remoteToSentenceGrammar(remoteRow));
          break;
        case 'grammar_relationships':
          await db.grammarRelationships.delete(oldId);
          await db.grammarRelationships.put(remoteToGrammarRelationship(remoteRow));
          break;
        case 'study_items':
          await db.studyItems.delete(oldId);
          await db.studyItems.put(remoteToStudyItem(remoteRow));
          break;
      }

      await db.syncRecordMeta.delete(recordMetaKey(entity, oldId));
      await putRecordMeta({
        entity,
        recordId: newId,
        version: remoteVersion,
        syncedVersion: remoteVersion,
        updatedAt: now,
      });

      if (entity === 'kanji') {
        await remapLinkReferences(db.vocabularyKanji, 'kanjiId', oldId, newId, 'vocabulary_kanji');
      } else if (entity === 'vocabulary_items') {
        await remapLinkReferences(db.vocabularyKanji, 'vocabularyItemId', oldId, newId, 'vocabulary_kanji');
        await remapLinkReferences(db.sentenceVocabulary, 'vocabularyItemId', oldId, newId, 'sentence_vocabulary');
      } else if (entity === 'grammar_patterns') {
        // Everything that points at the abandoned local pattern id must follow
        // the adopted remote one, or it pushes as an orphan.
        await remapLinkReferences(db.sentenceGrammar, 'grammarPatternId', oldId, newId, 'sentence_grammar');
        await remapRelationshipReferences(oldId, newId);
        await remapGrammarStudyItems(oldId, newId);
      } else if (entity === 'study_items') {
        // The abandoned study item may already have local review history and
        // a filed card-issue report; both must follow it to the adopted id or
        // they push as orphans (reviews) or point at nothing (issue reports).
        await remapLinkReferences(db.reviews, 'studyItemId', oldId, newId, 'reviews');
        await remapLinkReferences(db.cardIssueReports, 'studyItemId', oldId, newId, 'card_issue_reports');
      }
    },
  );
}

/**
 * Repoints local grammar_relationships from `oldId` to `newId`. A relationship
 * stores its two pattern ids in canonical order (a < b), so swapping one id can
 * flip the order — re-canonicalize, and update any queued push to match.
 */
async function remapRelationshipReferences(oldId: string, newId: string): Promise<void> {
  const db = getDb();
  const asA = await db.grammarRelationships.where('patternAId').equals(oldId).toArray();
  const asB = await db.grammarRelationships.where('patternBId').equals(oldId).toArray();
  const seen = new Set<string>();
  for (const relationship of [...asA, ...asB]) {
    if (seen.has(relationship.id)) continue;
    seen.add(relationship.id);
    let a = relationship.patternAId === oldId ? newId : relationship.patternAId;
    let b = relationship.patternBId === oldId ? newId : relationship.patternBId;
    if (a > b) [a, b] = [b, a];
    const updated = { ...relationship, patternAId: a, patternBId: b };
    await db.grammarRelationships.put(updated);
    await repointQueuedPayloads('grammar_relationships', relationship.id, updated);
  }
}

/**
 * Repoints the local study items (one per activity) that are about the
 * abandoned pattern id. If an item for the same (subject, activity) already
 * exists under `newId` — which can't happen in the stale-cache scenario this
 * exists for, since the device would have pulled that item along with the
 * pattern — it is left alone and logged, rather than merged blind (its reviews
 * would need repointing too).
 */
async function remapGrammarStudyItems(oldId: string, newId: string): Promise<void> {
  const db = getDb();
  const items = await db.studyItems
    .where('[subjectType+subjectId+activityType]')
    .between(['grammarPattern', oldId, ''], ['grammarPattern', oldId, '\uffff'])
    .toArray();
  for (const item of items) {
    const clash = await db.studyItems
      .where('[subjectType+subjectId+activityType]')
      .equals(['grammarPattern', newId, item.activityType])
      .first();
    if (clash) {
      syncLog('warn', 'Grammar study item already exists for adopted pattern; left unmerged', 'DEDUP_STUDY_ITEM_CLASH', {
        studyItemId: item.id,
        existingId: clash.id,
      });
      continue;
    }
    const updated = { ...item, subjectId: newId };
    await db.studyItems.put(updated);
    await repointQueuedPayloads('study_items', item.id, updated);
  }
}

/**
 * Rewrites the payload of **every** queued mutation for a record — not just the
 * first. A record can have more than one queue row (an enqueue race, before
 * `enqueueMutation` became atomic), and a twin left holding the old foreign key
 * fails its push forever.
 */
async function repointQueuedPayloads(
  entity: SyncEntity,
  recordId: string,
  payload: unknown,
): Promise<void> {
  const db = getDb();
  const rows = await db.syncQueue.where('[entity+recordId]').equals([entity, recordId]).toArray();
  for (const row of rows) {
    await db.syncQueue.put({ ...row, payload, lastError: undefined });
  }
}

/** Repoints every local link row's foreign key (and any queued push for it) from `oldId` to `newId`. */
async function remapLinkReferences<T extends { id: string }, F extends keyof T & string>(
  table: EntityTable<T, 'id'>,
  fkField: F,
  oldId: string,
  newId: string,
  syncEntity: SyncEntity,
): Promise<void> {
  const links = await table.where(fkField).equals(oldId).toArray();
  for (const link of links) {
    const updated: T = { ...link, [fkField]: newId };
    await table.put(updated);
    await repointQueuedPayloads(syncEntity, link.id, updated);
  }
}

/**
 * Entities where a push-time version conflict should just overwrite the
 * cloud row with this device's local payload rather than surfacing a
 * manual keep-local/keep-remote/duplicate conflict (ConflictPanel.tsx) —
 * `planner_sessions` (and `mining_imports`, import bookkeeping) is
 * session-execution bookkeeping, not durable content, so silently letting the most recently-pushing device win is an
 * acceptable simplification (confirmed with the user, see
 * docs/STATUS.md).
 */
const LAST_WRITE_WINS_ENTITIES = new Set<SyncEntity>(['planner_sessions', 'mining_imports', 'settings']);

/** Unconditionally overwrites the remote row with the local payload, ignoring the CAS mismatch that triggered `version_conflict` — see `LAST_WRITE_WINS_ENTITIES`. */
async function forcePushOverwrite(
  item: SyncQueueItem,
  userId: string,
): Promise<void> {
  const supabase = getSupabase();
  if (!supabase) return;
  const idCol = idColumnForEntity(item.entity);
  const localVersion = (await getRecordMeta(item.entity, item.recordId))
    ?.version ?? 1;
  const row = toRemoteRow(item.entity, item.payload, userId, localVersion);

  const { data: existing, error: readError } = await supabase
    .from(item.entity)
    .select('version')
    .eq(idCol, item.recordId)
    .maybeSingle();
  if (readError) throw new Error(readError.message);

  if (!existing) {
    const { error } = await supabase.from(item.entity).insert(row);
    if (error) throw new Error(error.message);
    await acknowledgeSyncedVersion(item.entity, item.recordId, localVersion);
    return;
  }

  const nextVersion = Number(existing.version) + 1;
  const { error } = await supabase
    .from(item.entity)
    .update({ ...row, version: nextVersion })
    .eq(idCol, item.recordId);
  if (error) throw new Error(error.message);
  await acknowledgeSyncedVersion(item.entity, item.recordId, nextVersion);
  syncLog('warn', 'Last-write-wins overwrite', 'LWW_OVERWRITE', {
    entity: item.entity,
    recordId: item.recordId,
    userId,
  });
}

/** Returns true when the queue row was kept for a rebased retry (not a real conflict). */
async function handlePushConflict(
  item: SyncQueueItem,
  userId: string,
): Promise<boolean> {
  const supabase = getSupabase();
  if (!supabase) return false;
  const idCol = idColumnForEntity(item.entity);
  const { data: remote } = await supabase
    .from(item.entity)
    .select('*')
    .eq(idCol, item.recordId)
    .maybeSingle();
  if (!remote) return false;
  const remoteVersion = Number(remote.version ?? 0);
  const localMeta = await getRecordMeta(item.entity, item.recordId);
  // The cloud row is a version this device itself acknowledged (e.g. its own
  // previous push), and the queued edit was just locked against an older base:
  // a quick follow-up edit racing its own earlier push, not a divergence.
  // Rebase the lock and retry rather than raising a conflict card.
  if (
    localMeta?.syncedVersion === remoteVersion &&
    item.expectedVersion !== remoteVersion
  ) {
    const db = getDb();
    const row = await db.syncQueue.get(item.id);
    if (row) {
      await db.syncQueue.put({ ...row, expectedVersion: remoteVersion });
      syncLog('debug', 'Conflict rebased: own earlier push', 'CONFLICT_REBASE', {
        entity: item.entity,
        recordId: item.recordId,
      });
      return true;
    }
  }
  // Align optimistic-lock base to cloud so Keep local / later edits can push.
  await putRecordMeta({
    entity: item.entity,
    recordId: item.recordId,
    version: localMeta?.version ?? remoteVersion,
    syncedVersion: remoteVersion,
    updatedAt: new Date().toISOString(),
    deletedAt: localMeta?.deletedAt,
  });
  // A version_conflict is a raw CAS mismatch — it doesn't mean the content
  // actually diverged. Two near-simultaneous saves that land on the same
  // resulting state (or a queued mutation landing right after another
  // already wrote it) hit this with nothing left to decide; settle those
  // automatically instead of asking the learner to click through a
  // conflict card with no real diff (reported 2026-09-04 — "no other diff
  // lines highlighted").
  if (conflictContentsMatch(item.payload, remote, item.entity)) {
    syncLog('debug', 'Conflict auto-settled: no content difference', 'CONFLICT_NOOP', {
      entity: item.entity,
      recordId: item.recordId,
    });
    return false;
  }
  await addConflict({
    entity: item.entity,
    recordId: item.recordId,
    localPayload: item.payload,
    remotePayload: remote,
    localVersion: item.expectedVersion ?? 0,
    remoteVersion,
  });
  syncLog('warn', 'Conflict recorded', 'CONFLICT', {
    entity: item.entity,
    recordId: item.recordId,
    userId,
  });
  return false;
}

const MEMBERSHIP_REPAIR_INTERVAL_MS = 30 * 60 * 1000;
let lastMembershipRepairAt = 0;

/**
 * Self-heal for a sentence that has no book membership locally though the cloud
 * has one (a skipped/lost sync event). Without it the suspended-book/chapter
 * filter can't see the sentence's book and its cards leak into the global
 * review queue. Refetches memberships for such sentences; throttled because
 * genuinely book-less sentences would otherwise be re-queried every pull.
 */
export async function repairMissingBookMemberships(force = false): Promise<number> {
  const supabase = getSupabase();
  if (!supabase) return 0;
  if (!force && Date.now() - lastMembershipRepairAt < MEMBERSHIP_REPAIR_INTERVAL_MS) return 0;
  lastMembershipRepairAt = Date.now();
  const db = getDb();
  const [sentenceIds, memberSentenceIds] = await Promise.all([
    db.sentences.toCollection().primaryKeys() as Promise<string[]>,
    db.bookSentences.orderBy('sentenceId').uniqueKeys() as Promise<string[]>,
  ]);
  const haveMembership = new Set(memberSentenceIds);
  const missing = sentenceIds.filter((id) => !haveMembership.has(id));
  if (missing.length === 0) return 0;

  const pending = await listPendingMutations();
  const pendingIds = new Set(
    pending.filter((item) => item.entity === 'book_sentences').map((item) => item.recordId),
  );
  let repaired = 0;
  for (let i = 0; i < missing.length; i += 100) {
    const { data, error } = await supabase
      .from('book_sentences')
      .select('*')
      .in('sentence_id', missing.slice(i, i + 100))
      .is('deleted_at', null);
    if (error) throw new Error(error.message);
    const rows = ((data ?? []) as Record<string, unknown>[]).filter(
      (row) => !pendingIds.has(String(row.id)),
    );
    if (rows.length === 0) continue;
    await db.bookSentences.bulkPut(rows.map((row) => remoteToBookSentence(row)));
    for (const row of rows) {
      const version = Number(row.version ?? 1);
      await putRecordMeta({
        entity: 'book_sentences',
        recordId: String(row.id),
        version,
        syncedVersion: version,
        updatedAt: String(row.updated_at ?? new Date().toISOString()),
      });
    }
    repaired += rows.length;
  }
  if (repaired > 0) {
    syncLog('info', `Restored ${repaired} missing book membership(s)`, 'MEMBERSHIP_REPAIR');
  }
  return repaired;
}

/**
 * True only when this device has never pulled and holds nothing that a
 * snapshot replace could destroy: no cursor, no queued writes, no tracked
 * records and no local study data. Exported for tests.
 */
export async function isFreshDevice(meta: { lastPullEventId: number }): Promise<boolean> {
  if (meta.lastPullEventId !== 0) return false;
  const db = getDb();
  const [queued, tracked, conflicts] = await Promise.all([
    db.syncQueue.count(),
    db.syncRecordMeta.count(),
    db.syncConflicts.count(),
  ]);
  if (queued > 0 || tracked > 0 || conflicts > 0) return false;
  return !(await hasLocalStudyData());
}

async function pullChanges(): Promise<void> {
  const supabase = getSupabase();
  if (!supabase) return;
  const t0 = Date.now();
  const {
    data: { session },
  } = await supabase.auth.getSession();
  const userId = session?.user?.id;
  if (!userId) return;

  let meta = await ensureSyncMeta();
  if (await isFreshDevice(meta)) {
    // The event log is append-only (~4 events per live row), so replaying it
    // from 0 costs thousands of round-trips for what a table snapshot fetches
    // in a few dozen pages. replaceLocalWithCloud also moves the cursor to
    // the newest event, taking over from the incremental pull below.
    syncLog('info', 'Fresh device: bootstrapping from cloud tables', 'PULL_BOOTSTRAP');
    await replaceLocalWithCloud(userId);
    meta = await ensureSyncMeta();
  }
  const deferred = new Set<number>(meta.deferredPullEventIds ?? []);
  syncLog('debug', `Pull start: session+meta ${Date.now() - t0}ms, ${deferred.size} deferred, cursor ${meta.lastPullEventId}`, 'PULL_TIMING');

  // 1. Re-attempt events an earlier pull declined for a transient reason
  //    (local pending write / open conflict / meta that looked newer). The
  //    forward cursor already moved past them, so without this a momentary
  //    skip becomes a permanent missing row.
  if (deferred.size > 0) {
    const ids = [...deferred].sort((a, b) => a - b);
    for (let i = 0; i < ids.length; i += DEFERRED_FETCH_CHUNK) {
      const chunk = ids.slice(i, i + DEFERRED_FETCH_CHUNK);
      const tChunk = Date.now();
      const { data: events, error } = await supabase
        .from('sync_events')
        .select('*')
        .eq('owner_id', userId)
        .in('id', chunk)
        .order('id', { ascending: true });
      if (error) throw new Error(error.message);
      const tFetched = Date.now() - tChunk;
      const seen = new Set((events ?? []).map((event) => Number(event.id)));
      // An id we can no longer see shouldn't happen (events are never
      // deleted) — but don't spin on it forever if it does.
      for (const id of chunk) if (!seen.has(id)) deferred.delete(id);
      if (events?.length) {
        const { skipped } = await applyRemoteEventsBatch(events);
        for (const id of seen) if (!skipped.includes(id)) deferred.delete(id);
      }
      syncLog('debug', `Deferred chunk ${i / DEFERRED_FETCH_CHUNK + 1}: fetch ${tFetched}ms, total ${Date.now() - tChunk}ms`, 'PULL_TIMING');
    }
    await updateSyncMeta({ deferredPullEventIds: [...deferred] });
  }

  // 2. Forward pull of anything past the cursor.
  let cursor = meta.lastPullEventId;
  let keepGoing = true;
  while (keepGoing) {
    const tPage = Date.now();
    const { data: events, error } = await supabase
      .from('sync_events')
      .select('*')
      .eq('owner_id', userId)
      .gt('id', cursor)
      .order('id', { ascending: true })
      .limit(PULL_PAGE_SIZE);
    if (error) throw new Error(error.message);
    const tQuery = Date.now() - tPage;
    if (!events?.length) {
      syncLog('debug', `Pull page query: ${tQuery}ms, empty`, 'PULL_TIMING');
      break;
    }

    const { skipped } = await applyRemoteEventsBatch(events);
    syncLog('debug', `Pull page: ${events.length} events, query ${tQuery}ms, apply ${Date.now() - tPage - tQuery}ms`, 'PULL_TIMING');
    notePullPage(events.length, skipped.length);
    for (const id of skipped) deferred.add(id);
    cursor = Number(events[events.length - 1]!.id);

    let next = [...deferred];
    if (next.length > MAX_DEFERRED_PULL_EVENTS) {
      next = next.sort((a, b) => b - a).slice(0, MAX_DEFERRED_PULL_EVENTS);
      deferred.clear();
      for (const id of next) deferred.add(id);
    }
    await updateSyncMeta({ lastPullEventId: cursor, deferredPullEventIds: next });
    keepGoing = events.length === PULL_PAGE_SIZE;
  }
}

/**
 * Local-only checks deciding whether a remote sync_events row is worth
 * fetching at all — split out of applyRemoteEvent so pullChanges can run
 * these (cheap Dexie reads) before doing any network fetch, and batch the
 * fetch for everything that survives. `pending` can be pre-fetched once per
 * page instead of once per event. Exported for unit tests.
 */
export async function shouldApplyRemoteEvent(
  entity: SyncEntity,
  recordId: string,
  op: string,
  version: number,
  pending?: SyncQueueItem[],
): Promise<boolean> {
  return (await classifyRemoteEvent(entity, recordId, op, version, pending)) === 'apply';
}

/** Record-meta and row-presence for a whole page, read with bulkGet. */
type PagePrefetch = {
  meta: Map<string, SyncRecordMeta | undefined>;
  present: Set<string>;
};

async function prefetchPage(
  events: Array<{ entity: string; record_id: unknown }>,
): Promise<PagePrefetch> {
  const db = getDb();
  const keys = [
    ...new Set(events.map((e) => recordMetaKey(e.entity as SyncEntity, String(e.record_id)))),
  ];
  const metas = await db.syncRecordMeta.bulkGet(keys);
  const meta = new Map<string, SyncRecordMeta | undefined>();
  keys.forEach((key, i) => meta.set(key, metas[i]));
  const byEntity = new Map<SyncEntity, string[]>();
  for (const m of metas) {
    if (!m) continue;
    const ids = byEntity.get(m.entity);
    if (ids) ids.push(m.recordId);
    else byEntity.set(m.entity, [m.recordId]);
  }
  const present = new Set<string>();
  for (const [entity, ids] of byEntity) {
    const table = entityTable(entity);
    if (!table) {
      for (const id of ids) present.add(`${entity}:${id}`);
      continue;
    }
    const rows = await table.bulkGet(ids);
    ids.forEach((id, i) => {
      if (rows[i] != null) present.add(`${entity}:${id}`);
    });
  }
  return { meta, present };
}

/** 'defer' = transient skip worth retrying later (local pending write / open
 *  conflict); 'have' = already applied locally, nothing to retry. */
async function classifyRemoteEvent(
  entity: SyncEntity,
  recordId: string,
  op: string,
  version: number,
  pending?: SyncQueueItem[],
  blocked?: Set<string>,
  prefetched?: PagePrefetch,
): Promise<'apply' | 'defer' | 'have'> {
  if (blocked) {
    // Page path: pending writes and open conflicts were read once up front.
    // Re-reading the conflicts table per event made a 500-event page cost
    // 500 full table scans.
    if (blocked.has(`${entity}:${recordId}`)) return 'defer';
  } else {
    const pendingItems = pending ?? (await listPendingMutations());
    const hasLocalPending = pendingItems.some(
      (p) => p.entity === entity && p.recordId === recordId,
    );
    if (hasLocalPending) return 'defer';
    if (await hasOpenConflict(entity, recordId)) return 'defer';
  }

  const localMeta = prefetched
    ? prefetched.meta.get(recordMetaKey(entity, recordId))
    : await getRecordMeta(entity, recordId);
  if (localMeta && localMeta.version >= version && op !== 'delete') {
    // Trust "already have this version" only if the row is actually present.
    // Stale record-meta (row dropped locally by a partial clear / failed
    // write, meta kept) otherwise makes every future event for it skip
    // forever — the permanent-missing-row bug this guards against.
    const present = prefetched
      ? prefetched.present.has(`${entity}:${recordId}`)
      : await localRecordExists(entity, recordId);
    if (present) return 'have';
  }
  return 'apply';
}

/** Whether the Dexie row for a synced record is present locally. Mirrors
 *  applyRemoteDelete's entity→table switch. */
function entityTable(entity: SyncEntity): Table<unknown, string> | undefined {
  const db = getDb();
  switch (entity) {
    case 'books':
      return db.books;
    case 'sentences':
      return db.sentences;
    case 'book_sentences':
      return db.bookSentences;
    case 'analyses':
      return db.analyses;
    case 'import_batches':
      return db.importBatches;
    case 'inbox':
      return db.inbox;
    case 'reference_audio':
      return db.sentenceAudio;
    case 'study_items':
      return db.studyItems;
    case 'reviews':
      return db.reviews;
    case 'vocabulary_items':
      return db.vocabularyItems;
    case 'sentence_vocabulary':
      return db.sentenceVocabulary;
    case 'kanji':
      return db.kanji;
    case 'vocabulary_kanji':
      return db.vocabularyKanji;
    case 'vocabulary_confusions':
      return db.vocabularyConfusions;
    case 'card_issue_reports':
      return db.cardIssueReports;
    case 'grammar_patterns':
      return db.grammarPatterns;
    case 'sentence_grammar':
      return db.sentenceGrammar;
    case 'grammar_relationships':
      return db.grammarRelationships;
    case 'planner_sessions':
      return db.plannerSessions;
    case 'sync_issue_reports':
      return db.syncIssueReports;
    case 'chunk_issue_reports':
      return db.chunkIssueReports;
    case 'pitch_drill_attempts':
      return db.pitchDrillAttempts;
    case 'review_trouble_logs':
      return db.reviewTroubleLogs;
    case 'sentence_learning_events':
      return db.sentenceLearningEvents;
    case 'gloss_decisions':
      return db.glossDecisions;
    case 'clause_question_feedback':
      return db.clauseQuestionFeedback;
    case 'named_podcast_feeds':
      return db.namedPodcastFeeds;
    case 'mining_imports':
      return db.miningImports;
    case 'sentence_extras':
      return db.sentenceExtras;
    case 'settings':
      // AppSettings' literal-typed id makes the EntityTable not structurally assignable
      // to Table<unknown, string>; the entity layer only uses get()/put() with 'settings'.
      return db.settings as unknown as Table<unknown, string>;
    default:
      return undefined;
  }
}

async function localRecordExists(entity: SyncEntity, recordId: string): Promise<boolean> {
  const table = entityTable(entity);
  // Unknown entity — assume present so we don't loop re-fetching it.
  if (!table) return true;
  return (await table.get(recordId)) != null;
}

/**
 * Decide delete vs. upsert for an already-fetched (possibly absent) remote
 * row. Shared by applyRemoteEvent's single-row fetch and
 * applyRemoteEventsBatch's batched fetch, so the two paths can't silently
 * diverge on this decision.
 */
async function applyFetchedRemote(
  entity: SyncEntity,
  recordId: string,
  version: number,
  remote: Record<string, unknown> | null | undefined,
): Promise<void> {
  if (!remote || remote.deleted_at) {
    await applyRemoteDelete(entity, recordId, version);
    return;
  }
  // Prefer the fetched row's real version over the triggering event's — when
  // re-applying a deferred (older) event the two can differ, and record-meta
  // should track what we actually wrote, not the stale event.
  const effectiveVersion =
    remote.version != null ? Number(remote.version) : version;
  await applyRemoteUpsert(entity, remote, effectiveVersion);
}

/** Apply a remote sync_events row. Exported for unit tests. */
export async function applyRemoteEvent(
  entity: SyncEntity,
  recordId: string,
  op: string,
  version: number,
): Promise<void> {
  if (!(await shouldApplyRemoteEvent(entity, recordId, op, version))) return;

  const supabase = getSupabase();
  if (!supabase) return;
  const idCol = idColumnForEntity(entity);
  const { data: remote, error } = await supabase
    .from(entity)
    .select('*')
    .eq(idCol, recordId)
    .maybeSingle();
  if (error) throw new Error(error.message);

  await applyFetchedRemote(entity, recordId, version, remote as Record<string, unknown> | null);
}

/**
 * Apply a whole page of sync_events rows, batching the remote fetch by
 * entity (one `.in(idCol, recordIds)` query per entity present in the page)
 * instead of one query per row. A large one-time backlog (e.g. a bulk
 * catalog import) can be thousands of rows; fetching each individually is
 * thousands of sequential round-trips, slow enough on a mobile connection to
 * look permanently stuck. Preserves applyRemoteEvent's per-event skip
 * checks and local-write order — see comment below on why grouping by
 * entity is safe for cross-entity (parent/child) dependencies.
 */
export async function applyRemoteEventsBatch(
  events: Array<{
    id: number | string;
    entity: string;
    record_id: unknown;
    op: string;
    version: unknown;
  }>,
): Promise<{ skipped: number[] }> {
  const pending = await listPendingMutations();
  const blocked = new Set<string>(pending.map((p) => `${p.entity}:${p.recordId}`));
  for (const c of await listOpenConflicts()) blocked.add(`${c.entity}:${c.recordId}`);

  const prefetched = await prefetchPage(events);

  type PendingFetch = { entity: SyncEntity; recordId: string; version: number };
  const toFetch: PendingFetch[] = [];
  const skipped: number[] = [];
  const verdicts = { apply: 0, have: 0, defer: 0 };
  const entityCounts: Record<string, number> = {};
  for (const event of events) {
    // Events for tables that no longer exist (see RETIRED_SYNC_ENTITIES) are skipped, not fetched.
    if (RETIRED_SYNC_ENTITIES.has(String(event.entity))) continue;
    const entity = event.entity as SyncEntity;
    const recordId = String(event.record_id);
    const op = String(event.op);
    const version = Number(event.version);
    const verdict = await classifyRemoteEvent(entity, recordId, op, version, pending, blocked, prefetched);
    verdicts[verdict] += 1;
    entityCounts[entity] = (entityCounts[entity] ?? 0) + 1;
    if (verdict === 'apply') toFetch.push({ entity, recordId, version });
    else if (verdict === 'defer') skipped.push(Number(event.id));
  }
  // Whose events are these? 'have' = echo of our own push (no fetch needed).
  syncLog(
    'debug',
    `Pull page verdicts: apply ${verdicts.apply}, have ${verdicts.have}, defer ${verdicts.defer}`,
    'PULL_TIMING',
    { entities: entityCounts },
  );
  if (!toFetch.length) return { skipped };

  const supabase = getSupabase();
  if (!supabase) return { skipped };

  // Grouping by entity (rather than fetching in original event order) is
  // safe for our fixed, type-level dependency graph (kanji/vocabulary_items
  // before sentence_vocabulary/vocabulary_kanji/vocabulary_confusions,
  // study_items before reviews, etc.): as long as an entity's *first* occurrence in the page
  // follows real event order (it does — Map preserves insertion order, and
  // events are processed in ascending id order), every parent-entity event
  // in the page is applied before any child-entity event, which is at least
  // as strict as strict chronological order and never looser.
  const byEntity = new Map<SyncEntity, PendingFetch[]>();
  for (const item of toFetch) {
    const list = byEntity.get(item.entity);
    if (list) list.push(item);
    else byEntity.set(item.entity, [item]);
  }

  // Network first, writes after: an IndexedDB transaction auto-commits if it
  // awaits anything that isn't IndexedDB, so the fetches stay outside it.
  const tFetch = Date.now();
  const fetched: Array<{
    entity: SyncEntity;
    recordId: string;
    version: number;
    remote: Record<string, unknown> | undefined;
  }> = [];
  for (const [entity, items] of byEntity) {
    const idCol = idColumnForEntity(entity);
    const recordIds = [...new Set(items.map((item) => item.recordId))];
    // Chunked: 500 ids in one `.in()` overflows PostgREST's URL limit → 400.
    // Chunks run concurrently (bounded): rows with big JSON drafts (e.g.
    // sentence_extras) made the sequential round-trips dominate a page.
    const rows: Array<Record<string, unknown>> = [];
    const chunks: string[][] = [];
    for (let i = 0; i < recordIds.length; i += PULL_FETCH_CHUNK) {
      chunks.push(recordIds.slice(i, i + PULL_FETCH_CHUNK));
    }
    for (let i = 0; i < chunks.length; i += PULL_FETCH_CONCURRENCY) {
      const results = await Promise.all(
        chunks.slice(i, i + PULL_FETCH_CONCURRENCY).map(async (chunk) => {
          const { data, error } = await supabase.from(entity).select('*').in(idCol, chunk);
          if (error) throw new Error(error.message);
          return (data ?? []) as Array<Record<string, unknown>>;
        }),
      );
      for (const r of results) rows.push(...r);
    }
    const byRecordId = new Map(
      rows.map((row) => [
        String((row as Record<string, unknown>)[idCol]),
        row as Record<string, unknown>,
      ]),
    );
    // The fetched row is always the latest state, so several events for one
    // record in a page collapse to a single write (rows like a book with many
    // chapters can be megabytes; re-writing per event stalls the pull).
    const latestVersion = new Map<string, number>();
    for (const item of items) {
      latestVersion.set(item.recordId, Math.max(latestVersion.get(item.recordId) ?? 0, item.version));
    }
    for (const [recordId, version] of latestVersion) {
      fetched.push({ entity, recordId, version, remote: byRecordId.get(recordId) });
    }
  }

  // One transaction for the whole page. Each row used to be two auto-committed
  // transactions (the row, then its record-meta); iOS WebKit's ~100ms commit
  // made a 100-event page take ~20s, which held the single in-flight sync cycle
  // (and every push queued behind it) for minutes after a big import.
  const tWrite = Date.now();
  const db = getDb();
  // Committed in slices of PULL_WRITE_SLICE rows: the transaction spans every table, so one 500-row transaction
  // held IndexedDB for 25-43 s on a phone (2026-12-10 reports) and every page read queued behind it. Slices keep
  // fetch order (parents before children) and the cursor still only advances after the whole page, so a
  // reload mid-page just re-classifies the remainder (already-applied rows verdict "have").
  for (let i = 0; i < fetched.length; i += PULL_WRITE_SLICE) {
    const slice = fetched.slice(i, i + PULL_WRITE_SLICE);
    // Clips live in their own database: awaiting that IO inside this transaction could let it commit early, so
    // reference_audio rows are applied outside it.
    await db.transaction('rw', db.tables, async () => {
      for (const item of slice) {
        if (item.entity === 'reference_audio') continue;
        await applyFetchedRemote(item.entity, item.recordId, item.version, item.remote);
      }
    });
    for (const item of slice) {
      if (item.entity === 'reference_audio') await applyFetchedRemote(item.entity, item.recordId, item.version, item.remote);
    }
    // Let queued reads (the page the learner is waiting on) run between slices.
    if (i + PULL_WRITE_SLICE < fetched.length) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  syncLog('debug', `Pull page apply split: fetch ${tWrite - tFetch}ms, write ${Date.now() - tWrite}ms, ${fetched.length} rows`, 'PULL_TIMING');

  return { skipped };
}

async function applyRemoteDelete(
  entity: SyncEntity,
  recordId: string,
  version: number,
): Promise<void> {
  const db = getDb();
  switch (entity) {
    case 'books':
      await db.transaction('rw', db.bookSentences, db.books, async () => {
        await db.bookSentences.where('bookId').equals(recordId).delete();
        await db.books.delete(recordId);
      });
      break;
    case 'sentences':
      await db.sentences.delete(recordId);
      break;
    case 'book_sentences':
      await db.bookSentences.delete(recordId);
      break;
    case 'analyses':
      await db.analyses.delete(recordId);
      break;
    case 'import_batches':
      await db.importBatches.delete(recordId);
      break;
    case 'inbox':
      await db.inbox.delete(recordId);
      break;
    case 'reference_audio':
      await db.sentenceAudio.delete(recordId);
      break;
    case 'study_items':
      await db.studyItems.delete(recordId);
      break;
    case 'reviews':
      await db.reviews.delete(recordId);
      break;
    case 'vocabulary_items':
      await db.vocabularyItems.delete(recordId);
      break;
    case 'sentence_vocabulary':
      await db.sentenceVocabulary.delete(recordId);
      break;
    case 'kanji':
      await db.kanji.delete(recordId);
      break;
    case 'vocabulary_kanji':
      await db.vocabularyKanji.delete(recordId);
      break;
    case 'vocabulary_confusions':
      await db.vocabularyConfusions.delete(recordId);
      break;
    case 'card_issue_reports':
      await db.cardIssueReports.delete(recordId);
      break;
    case 'grammar_patterns':
      await db.grammarPatterns.delete(recordId);
      break;
    case 'sentence_grammar':
      await db.sentenceGrammar.delete(recordId);
      break;
    case 'grammar_relationships':
      await db.grammarRelationships.delete(recordId);
      break;
    case 'planner_sessions':
      await db.plannerSessions.delete(recordId);
      break;
    case 'sync_issue_reports':
      await db.syncIssueReports.delete(recordId);
      break;
    case 'chunk_issue_reports':
      await db.chunkIssueReports.delete(recordId);
      break;
    case 'pitch_drill_attempts':
      await db.pitchDrillAttempts.delete(recordId);
      break;
    case 'review_trouble_logs':
      await db.reviewTroubleLogs.delete(recordId);
      break;
    case 'sentence_learning_events':
      await db.sentenceLearningEvents.delete(recordId);
      break;
    case 'gloss_decisions':
      await db.glossDecisions.delete(recordId);
      break;
    case 'clause_question_feedback':
      await db.clauseQuestionFeedback.delete(recordId);
      break;
    case 'named_podcast_feeds':
      await db.namedPodcastFeeds.delete(recordId);
      break;
    case 'mining_imports':
      await db.miningImports.delete(recordId);
      break;
    case 'sentence_extras':
      await db.sentenceExtras.delete(recordId);
      break;
  }
  await putRecordMeta({
    entity,
    recordId,
    version,
    syncedVersion: version,
    updatedAt: new Date().toISOString(),
    deletedAt: new Date().toISOString(),
  });
}

/** Apply one already-fetched remote row to Dexie. Exported for unit tests. */
export async function applyRemoteUpsert(
  entity: SyncEntity,
  remote: Record<string, unknown>,
  version: number,
): Promise<void> {
  const db = getDb();
  switch (entity) {
    case 'books':
      await db.books.put(remoteToBook(remote));
      break;
    case 'sentences':
      await db.sentences.put(remoteToSentence(remote));
      break;
    case 'book_sentences':
      await db.bookSentences.put(remoteToBookSentence(remote));
      break;
    case 'analyses':
      await db.analyses.put(remoteToAnalysis(remote));
      break;
    case 'import_batches':
      await db.importBatches.put(remoteToImportBatch(remote));
      break;
    case 'inbox':
      await db.inbox.put(remoteToInbox(remote));
      break;
    case 'reference_audio': {
      // Metadata only — blobs download on demand (hydrateMissingReferenceAudio
      // after the pull, or the play-time self-heal in nativeAudio.ts).
      const meta = remoteToReferenceAudio(remote);
      const existing = await db.sentenceAudio.get(meta.id);
      if (existing) {
        // A re-cut/replaced clip keeps its id (the cloud row's version bumps and
        // its file is overwritten), so a device holding the old blob would keep
        // playing the stale audio. A size that differs from the cloud row's —
        // with no local upload still queued — means the blob is stale: blank it
        // so hydrateMissingReferenceAudio refetches the current file.
        const staleBlob =
          meta.sizeBytes! > 0 &&
          existing.blob.size > 0 &&
          existing.blob.size !== meta.sizeBytes &&
          (await db.syncQueue
            .where('[entity+recordId]')
            .equals(['reference_audio', meta.id])
            .count()) === 0;
        await db.sentenceAudio.put({
          ...existing,
          ...(staleBlob ? { blob: new Blob([], { type: meta.mimeType }) } : {}),
          sentenceId: meta.sentenceId,
          sourceId: meta.sourceId,
          sourceSentenceId: meta.sourceSentenceId,
          sourceTitle: meta.sourceTitle,
          sourceUrl: meta.sourceUrl,
          bookId: meta.bookId,
          mimeType: meta.mimeType,
          durationMs: meta.durationMs,
          startMs: meta.startMs,
          endMs: meta.endMs,
          trimStartMs: meta.trimStartMs,
          trimEndMs: meta.trimEndMs,
        });
        if (staleBlob) noteAudioStub(meta.id);
        break;
      }
      // No local row yet (audio imported on another device, or a
      // re-segmentation backfill). Create a blob-less placeholder so the
      // sentence shows its audio affordance; the blob hydrates separately.
      const syncMeta = await ensureSyncMeta();
      if (!syncMeta.syncReferenceAudio) break;
      await db.sentenceAudio.put({
        id: meta.id,
        sentenceId: meta.sentenceId,
        sourceId: meta.sourceId,
        sourceSentenceId: meta.sourceSentenceId,
        sourceTitle: meta.sourceTitle,
        sourceUrl: meta.sourceUrl,
        bookId: meta.bookId,
        mimeType: meta.mimeType,
        durationMs: meta.durationMs,
        startMs: meta.startMs,
        endMs: meta.endMs,
        trimStartMs: meta.trimStartMs,
        trimEndMs: meta.trimEndMs,
        blob: new Blob([], { type: meta.mimeType }),
        importedAt: meta.importedAt,
      });
      noteAudioStub(meta.id);
      break;
    }
    case 'study_items':
      await db.studyItems.put(remoteToStudyItem(remote));
      break;
    case 'reviews':
      await db.reviews.put(remoteToReview(remote));
      break;
    case 'vocabulary_items':
      await db.vocabularyItems.put(remoteToVocabularyItem(remote));
      break;
    case 'sentence_vocabulary':
      await db.sentenceVocabulary.put(remoteToSentenceVocabulary(remote));
      break;
    case 'kanji':
      await db.kanji.put(remoteToKanji(remote));
      break;
    case 'vocabulary_kanji':
      await db.vocabularyKanji.put(remoteToVocabularyKanji(remote));
      break;
    case 'vocabulary_confusions':
      await db.vocabularyConfusions.put(remoteToVocabularyConfusion(remote));
      break;
    case 'card_issue_reports':
      await db.cardIssueReports.put(remoteToCardIssueReport(remote));
      break;
    case 'grammar_patterns':
      await db.grammarPatterns.put(remoteToGrammarPattern(remote));
      break;
    case 'sentence_grammar':
      await db.sentenceGrammar.put(remoteToSentenceGrammar(remote));
      break;
    case 'grammar_relationships':
      await db.grammarRelationships.put(remoteToGrammarRelationship(remote));
      break;
    case 'planner_sessions':
      await db.plannerSessions.put(remoteToPlannerSession(remote));
      break;
    case 'sync_issue_reports':
      await db.syncIssueReports.put(remoteToSyncIssueReport(remote));
      break;
    case 'chunk_issue_reports':
      await db.chunkIssueReports.put(remoteToChunkIssueReport(remote));
      break;
    case 'pitch_drill_attempts':
      await db.pitchDrillAttempts.put(remoteToPitchDrillAttempt(remote));
      break;
    case 'review_trouble_logs':
      await db.reviewTroubleLogs.put(remoteToReviewTroubleLog(remote));
      break;
    case 'sentence_learning_events':
      await db.sentenceLearningEvents.put(remoteToSentenceLearningEvent(remote));
      break;
    case 'gloss_decisions':
      await db.glossDecisions.put(remoteToGlossDecision(remote));
      break;
    case 'clause_question_feedback':
      await db.clauseQuestionFeedback.put(remoteToClauseQuestionFeedback(remote));
      break;
    case 'named_podcast_feeds':
      await db.namedPodcastFeeds.put(remoteToNamedPodcastFeed(remote));
      break;
    case 'mining_imports':
      await db.miningImports.put(remoteToMiningImport(remote));
      break;
    case 'sentence_extras':
      await db.sentenceExtras.put(remoteToSentenceExtras(remote));
      break;
    case 'settings': {
      // Merge, never replace: the row also holds per-device fields (theme,
      // TTS, quiet mode) the remote payload must not overwrite.
      const current = (await db.settings.get(SETTINGS_RECORD_ID)) ?? DEFAULT_SETTINGS;
      await db.settings.put(mergeSyncedSettings(current, remoteToSettings(remote)));
      break;
    }
  }
  const recordId =
    entity === 'analyses' || entity === 'inbox'
      ? String(remote.sentence_id)
      : String(remote.id);
  await putRecordMeta({
    entity,
    recordId,
    version,
    syncedVersion: version,
    updatedAt: String(remote.updated_at ?? new Date().toISOString()),
  });
}

/** Upload all local data for first-login migration (excludes audio blobs). */
export async function uploadAllLocalData(userId: string): Promise<void> {
  const db = getDb();
  const books = await db.books.toArray();
  const sentences = await db.sentences.toArray();
  const bookSentences = await db.bookSentences.toArray();
  const analyses = await db.analyses.toArray();
  const batches = await db.importBatches.toArray();
  const inbox = await db.inbox.toArray();
  const studyItems = await db.studyItems.toArray();
  const reviews = await db.reviews.toArray();
  const kanjiRows = await db.kanji.toArray();
  const vocabularyItems = await db.vocabularyItems.toArray();
  const sentenceVocabulary = await db.sentenceVocabulary.toArray();
  const vocabularyKanji = await db.vocabularyKanji.toArray();
  const vocabularyConfusions = await db.vocabularyConfusions.toArray();
  const cardIssueReports = await db.cardIssueReports.toArray();
  const grammarPatterns = await db.grammarPatterns.toArray();
  const sentenceGrammar = await db.sentenceGrammar.toArray();
  const grammarRelationships = await db.grammarRelationships.toArray();
  const plannerSessions = await db.plannerSessions.toArray();
  const syncIssueReports = await db.syncIssueReports.toArray();
  const chunkIssueReports = await db.chunkIssueReports.toArray();
  const pitchDrillAttempts = await db.pitchDrillAttempts.toArray();
  const reviewTroubleLogs = await db.reviewTroubleLogs.toArray();
  const sentenceLearningEvents = await db.sentenceLearningEvents.toArray();
  const glossDecisions = await db.glossDecisions.toArray();
  const clauseQuestionFeedback = await db.clauseQuestionFeedback.toArray();
  const namedPodcastFeeds = await db.namedPodcastFeeds.toArray();
  const miningImports = await db.miningImports.toArray();
  const sentenceExtras = await db.sentenceExtras.toArray();

  for (const book of books) {
    await trackAndEnqueue('books', book.id, book);
  }
  for (const sentence of sentences) {
    await trackAndEnqueue('sentences', sentence.id, sentence);
  }
  for (const bs of bookSentences) {
    await trackAndEnqueue('book_sentences', bs.id, bs);
  }
  for (const analysis of analyses) {
    await trackAndEnqueue('analyses', analysis.sentenceId, analysis);
  }
  for (const batch of batches) {
    await trackAndEnqueue('import_batches', batch.id, batch);
  }
  for (const item of inbox) {
    await trackAndEnqueue('inbox', item.sentenceId, item);
  }
  for (const studyItem of studyItems) {
    await trackAndEnqueue('study_items', studyItem.id, studyItem);
  }
  for (const review of reviews) {
    await trackAndEnqueue('reviews', review.id, review);
  }
  for (const kanjiRow of kanjiRows) {
    await trackAndEnqueue('kanji', kanjiRow.id, kanjiRow);
  }
  for (const item of vocabularyItems) {
    await trackAndEnqueue('vocabulary_items', item.id, item);
  }
  for (const link of sentenceVocabulary) {
    await trackAndEnqueue('sentence_vocabulary', link.id, link);
  }
  for (const link of vocabularyKanji) {
    await trackAndEnqueue('vocabulary_kanji', link.id, link);
  }
  for (const confusion of vocabularyConfusions) {
    await trackAndEnqueue('vocabulary_confusions', confusion.id, confusion);
  }
  for (const report of cardIssueReports) {
    await trackAndEnqueue('card_issue_reports', report.id, report);
  }
  // grammarPatterns before sentenceGrammar/grammarRelationships — both
  // reference it, same parent-before-child ordering as kanji/vocabularyItems
  // before their link tables above.
  for (const pattern of grammarPatterns) {
    await trackAndEnqueue('grammar_patterns', pattern.id, pattern);
  }
  for (const link of sentenceGrammar) {
    await trackAndEnqueue('sentence_grammar', link.id, link);
  }
  for (const relationship of grammarRelationships) {
    await trackAndEnqueue('grammar_relationships', relationship.id, relationship);
  }
  for (const session of plannerSessions) {
    await trackAndEnqueue('planner_sessions', session.id, session);
  }
  for (const report of syncIssueReports) {
    await trackAndEnqueue('sync_issue_reports', report.id, report);
  }
  for (const report of chunkIssueReports) {
    await trackAndEnqueue('chunk_issue_reports', report.id, report);
  }
  for (const attempt of pitchDrillAttempts) {
    await trackAndEnqueue('pitch_drill_attempts', attempt.id, attempt);
  }
  for (const log of reviewTroubleLogs) {
    await trackAndEnqueue('review_trouble_logs', log.id, log);
  }
  for (const event of sentenceLearningEvents) {
    await trackAndEnqueue('sentence_learning_events', event.id, event);
  }
  for (const decision of glossDecisions) {
    await trackAndEnqueue('gloss_decisions', decision.id, decision);
  }
  for (const feedback of clauseQuestionFeedback) {
    await trackAndEnqueue('clause_question_feedback', feedback.id, feedback);
  }
  for (const feed of namedPodcastFeeds) {
    await trackAndEnqueue('named_podcast_feeds', feed.id, feed);
  }
  for (const miningImport of miningImports) {
    await trackAndEnqueue('mining_imports', miningImport.id, miningImport);
  }
  for (const extras of sentenceExtras) {
    await trackAndEnqueue('sentence_extras', extras.id, extras);
  }

  // One settings row: only the synced study-value slice leaves the device.
  await trackAndEnqueue('settings', SETTINGS_RECORD_ID, extractSyncedSettings(await ensureSettings(db)));

  await updateSyncMeta({ userId, migrationChoice: 'upload' });
  await runSyncCycle();
}

async function trackAndEnqueue(
  entity: SyncEntity,
  recordId: string,
  payload: unknown,
): Promise<void> {
  await putRecordMeta({
    entity,
    recordId,
    version: 1,
    syncedVersion: 0,
    updatedAt: new Date().toISOString(),
  });
  const { enqueueMutation } = await import('./queue');
  await enqueueMutation({
    entity,
    recordId,
    operation: 'upsert',
    expectedVersion: null,
    payload,
  });
}

/** Replace local Dexie tables with a full pull of the signed-in user's cloud data. */
export async function replaceLocalWithCloud(userId: string): Promise<void> {
  const supabase = getSupabase();
  if (!supabase) throw new Error('Supabase not configured');
  const db = getDb();

  // Read the cursor before the snapshot: events written while the tables page
  // in are then replayed by the next pull (idempotent) instead of being
  // skipped by a cursor taken afterwards.
  const { data: maxEvent } = await supabase
    .from('sync_events')
    .select('id')
    .eq('owner_id', userId)
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle();

  await db.transaction(
    'rw',
    [
      db.books,
      db.sentences,
      db.bookSentences,
      db.analyses,
      db.importBatches,
      db.inbox,
      db.studyItems,
      db.reviews,
      db.kanji,
      db.vocabularyItems,
      db.sentenceVocabulary,
      db.vocabularyKanji,
      db.vocabularyConfusions,
      db.cardIssueReports,
      db.grammarPatterns,
      db.sentenceGrammar,
      db.grammarRelationships,
      db.plannerSessions,
      db.syncIssueReports,
      db.chunkIssueReports,
      db.pitchDrillAttempts,
      db.reviewTroubleLogs,
      db.sentenceLearningEvents,
      db.glossDecisions,
      db.clauseQuestionFeedback,
      db.namedPodcastFeeds,
      db.miningImports,
      db.sentenceExtras,
      db.syncQueue,
      db.syncRecordMeta,
      db.syncConflicts,
    ],
    async () => {
      await db.books.clear();
      await db.sentences.clear();
      await db.bookSentences.clear();
      await db.analyses.clear();
      await db.importBatches.clear();
      await db.inbox.clear();
      await db.studyItems.clear();
      await db.reviews.clear();
      await db.kanji.clear();
      await db.vocabularyItems.clear();
      await db.sentenceVocabulary.clear();
      await db.vocabularyKanji.clear();
      await db.vocabularyConfusions.clear();
      await db.cardIssueReports.clear();
      await db.grammarPatterns.clear();
      await db.sentenceGrammar.clear();
      await db.grammarRelationships.clear();
      await db.plannerSessions.clear();
      await db.syncIssueReports.clear();
      await db.chunkIssueReports.clear();
      await db.pitchDrillAttempts.clear();
      await db.reviewTroubleLogs.clear();
      await db.sentenceLearningEvents.clear();
      await db.glossDecisions.clear();
      await db.clauseQuestionFeedback.clear();
      await db.namedPodcastFeeds.clear();
      await db.miningImports.clear();
      await db.sentenceExtras.clear();
      await db.syncQueue.clear();
      await db.syncRecordMeta.clear();
      await db.syncConflicts.clear();
    },
  );

  await pullFullTable('books', userId, async (rows) => {
    await db.books.bulkPut(rows.map((r) => remoteToBook(r)));
  });
  await pullFullTable('sentences', userId, async (rows) => {
    await db.sentences.bulkPut(rows.map((r) => remoteToSentence(r)));
  });
  await pullFullTable('book_sentences', userId, async (rows) => {
    await db.bookSentences.bulkPut(rows.map((r) => remoteToBookSentence(r)));
  });
  await pullFullTable('analyses', userId, async (rows) => {
    await db.analyses.bulkPut(rows.map((r) => remoteToAnalysis(r)));
  });
  await pullFullTable('import_batches', userId, async (rows) => {
    await db.importBatches.bulkPut(rows.map((r) => remoteToImportBatch(r)));
  });
  await pullFullTable('inbox', userId, async (rows) => {
    await db.inbox.bulkPut(rows.map((r) => remoteToInbox(r)));
  });
  await pullFullTable('study_items', userId, async (rows) => {
    await db.studyItems.bulkPut(rows.map((r) => remoteToStudyItem(r)));
  });
  await pullFullTable('reviews', userId, async (rows) => {
    await db.reviews.bulkPut(rows.map((r) => remoteToReview(r)));
  });
  await pullFullTable('kanji', userId, async (rows) => {
    await db.kanji.bulkPut(rows.map((r) => remoteToKanji(r)));
  });
  await pullFullTable('vocabulary_items', userId, async (rows) => {
    await db.vocabularyItems.bulkPut(rows.map((r) => remoteToVocabularyItem(r)));
  });
  await pullFullTable('sentence_vocabulary', userId, async (rows) => {
    await db.sentenceVocabulary.bulkPut(
      rows.map((r) => remoteToSentenceVocabulary(r)),
    );
  });
  await pullFullTable('vocabulary_kanji', userId, async (rows) => {
    await db.vocabularyKanji.bulkPut(
      rows.map((r) => remoteToVocabularyKanji(r)),
    );
  });
  await pullFullTable('vocabulary_confusions', userId, async (rows) => {
    await db.vocabularyConfusions.bulkPut(
      rows.map((r) => remoteToVocabularyConfusion(r)),
    );
  });
  await pullFullTable('card_issue_reports', userId, async (rows) => {
    await db.cardIssueReports.bulkPut(rows.map((r) => remoteToCardIssueReport(r)));
  });
  // grammarPatterns before sentenceGrammar/grammarRelationships — both
  // reference it, same parent-before-child ordering as kanji/vocabularyItems
  // above.
  await pullFullTable('grammar_patterns', userId, async (rows) => {
    await db.grammarPatterns.bulkPut(rows.map((r) => remoteToGrammarPattern(r)));
  });
  await pullFullTable('sentence_grammar', userId, async (rows) => {
    await db.sentenceGrammar.bulkPut(rows.map((r) => remoteToSentenceGrammar(r)));
  });
  await pullFullTable('grammar_relationships', userId, async (rows) => {
    await db.grammarRelationships.bulkPut(rows.map((r) => remoteToGrammarRelationship(r)));
  });
  await pullFullTable('planner_sessions', userId, async (rows) => {
    await db.plannerSessions.bulkPut(rows.map((r) => remoteToPlannerSession(r)));
  });
  await pullFullTable('sync_issue_reports', userId, async (rows) => {
    await db.syncIssueReports.bulkPut(rows.map((r) => remoteToSyncIssueReport(r)));
  });
  await pullFullTable('chunk_issue_reports', userId, async (rows) => {
    await db.chunkIssueReports.bulkPut(rows.map((r) => remoteToChunkIssueReport(r)));
  });
  await pullFullTable('pitch_drill_attempts', userId, async (rows) => {
    await db.pitchDrillAttempts.bulkPut(rows.map((r) => remoteToPitchDrillAttempt(r)));
  });
  await pullFullTable('review_trouble_logs', userId, async (rows) => {
    await db.reviewTroubleLogs.bulkPut(rows.map((r) => remoteToReviewTroubleLog(r)));
  });
  await pullFullTable('sentence_learning_events', userId, async (rows) => {
    await db.sentenceLearningEvents.bulkPut(rows.map((r) => remoteToSentenceLearningEvent(r)));
  });
  await pullFullTable('gloss_decisions', userId, async (rows) => {
    await db.glossDecisions.bulkPut(rows.map((r) => remoteToGlossDecision(r)));
  });
  await pullFullTable('clause_question_feedback', userId, async (rows) => {
    await db.clauseQuestionFeedback.bulkPut(rows.map((r) => remoteToClauseQuestionFeedback(r)));
  });
  await pullFullTable('named_podcast_feeds', userId, async (rows) => {
    await db.namedPodcastFeeds.bulkPut(rows.map((r) => remoteToNamedPodcastFeed(r)));
  });
  await pullFullTable('mining_imports', userId, async (rows) => {
    await db.miningImports.bulkPut(rows.map((r) => remoteToMiningImport(r)));
  });
  await pullFullTable('sentence_extras', userId, async (rows) => {
    await db.sentenceExtras.bulkPut(rows.map((r) => remoteToSentenceExtras(r)));
  });
  await pullFullTable('settings', userId, async (rows) => {
    const remote = rows[rows.length - 1];
    if (remote) await applyRemoteUpsert('settings', remote, Number(remote.version ?? 1));
  });

  // Reference audio: metadata only (blob-less placeholders), gated on the
  // opt-in toggle. Blobs hydrate via hydrateMissingReferenceAudio below.
  // Only touched when the toggle is on — audio the user imported locally on
  // this device isn't "cloud data" and shouldn't be dropped by this path if
  // they never opted into audio sync.
  const audioSyncMeta = await ensureSyncMeta();
  if (audioSyncMeta.syncReferenceAudio) {
    await db.sentenceAudio.clear();
    await pullFullTable('reference_audio', userId, async (rows) => {
      await db.sentenceAudio.bulkPut(
        rows.map((r) => {
          const meta = remoteToReferenceAudio(r);
          return {
            id: meta.id,
            sentenceId: meta.sentenceId,
            sourceId: meta.sourceId,
            sourceSentenceId: meta.sourceSentenceId,
            sourceTitle: meta.sourceTitle,
            sourceUrl: meta.sourceUrl,
            bookId: meta.bookId,
            mimeType: meta.mimeType,
            durationMs: meta.durationMs,
            startMs: meta.startMs,
            endMs: meta.endMs,
            blob: new Blob([], { type: meta.mimeType }),
            importedAt: meta.importedAt,
          };
        }),
      );
    });
    // Background: hundreds of downloads must not hold the sync cycle open
    // (the same reason the end-of-cycle hydration isn't awaited).
    void hydrateMissingReferenceAudio().catch((error) => {
      syncLog('warn', 'Reference-audio hydration failed', 'AUDIO_HYDRATE', {
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }

  await updateSyncMeta({
    userId,
    lastPullEventId: Number(maxEvent?.id ?? 0),
    deferredPullEventIds: [],
    migrationChoice: 'replace_cloud',
    lastSyncAt: new Date().toISOString(),
  });
}

const FULL_PULL_PAGE_SIZE = 1000;

async function pullFullTable(
  table: SyncEntity,
  userId: string,
  apply: (rows: Record<string, unknown>[]) => Promise<void>,
): Promise<void> {
  const supabase = getSupabase();
  if (!supabase) return;
  const keyColumn = table === 'analyses' || table === 'inbox' ? 'sentence_id' : 'id';
  // PostgREST caps a single response (1000 rows by default), so page through
  // the table — an unpaged select silently truncates larger tables.
  for (let from = 0; ; from += FULL_PULL_PAGE_SIZE) {
    const { data, error } = await supabase
      .from(table)
      .select('*')
      .eq('owner_id', userId)
      .is('deleted_at', null)
      .order(keyColumn, { ascending: true })
      .range(from, from + FULL_PULL_PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as Record<string, unknown>[];
    await apply(rows);
    for (const row of rows) {
      const recordId = String((row as Record<string, unknown>)[keyColumn]);
      const version = Number((row as { version: number }).version ?? 1);
      await putRecordMeta({
        entity: table,
        recordId,
        version,
        syncedVersion: version,
        updatedAt: String(
          (row as { updated_at: string }).updated_at ?? new Date().toISOString(),
        ),
      });
    }
    if (rows.length < FULL_PULL_PAGE_SIZE) break;
  }
}
