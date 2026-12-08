import {
  requestSyncAfterCommit,
  trackLocalMutation,
  trackLocalMutationsInTransaction,
} from '../sync/track';
import type { SyncEntity } from '../sync/types';
import { getDb } from './database';

/** Fire-and-forget sync enqueue after a local write. */
export function notifySync(
  entity: SyncEntity,
  recordId: string,
  payload: unknown,
  operation: 'upsert' | 'delete' = 'upsert',
): void {
  void trackLocalMutation({ entity, recordId, operation, payload }).catch(
    () => {
      // Sync failures must not break local edits.
    },
  );
}

export function notifySyncMany(
  items: Array<{
    entity: SyncEntity;
    recordId: string;
    payload: unknown;
    operation?: 'upsert' | 'delete';
  }>,
): void {
  if (items.length <= 1) {
    for (const item of items) {
      notifySync(item.entity, item.recordId, item.payload, item.operation ?? 'upsert');
    }
    return;
  }
  // One fire-and-forget call per row opened several IndexedDB transactions
  // each, all at once: a 2000-row import left a backlog that stalled every
  // later step on a phone (translation overrides 660s, 2026-12-08). Queue the
  // rows in a few serialized batch transactions instead.
  const batches: Array<typeof items> = [];
  for (let i = 0; i < items.length; i += NOTIFY_BATCH_SIZE) {
    batches.push(items.slice(i, i + NOTIFY_BATCH_SIZE));
  }
  for (const batch of batches) {
    notifyChain = notifyChain.then(() => queueBatch(batch)).catch(() => {
      // Sync failures must not break local edits.
    });
  }
}

const NOTIFY_BATCH_SIZE = 200;
let notifyChain: Promise<void> = Promise.resolve();

async function queueBatch(
  batch: Array<{
    entity: SyncEntity;
    recordId: string;
    payload: unknown;
    operation?: 'upsert' | 'delete';
  }>,
): Promise<void> {
  const db = getDb();
  let tracked = false;
  try {
    tracked = await db.transaction(
      'rw',
      db.syncMeta,
      db.syncQueue,
      db.syncRecordMeta,
      () => trackLocalMutationsInTransaction(batch),
    );
  } catch {
    tracked = false;
  }
  if (tracked) {
    requestSyncAfterCommit();
    return;
  }
  for (const item of batch) {
    notifySync(item.entity, item.recordId, item.payload, item.operation ?? 'upsert');
  }
}

type SinkOp = {
  entity: SyncEntity;
  recordId: string;
  payload: unknown;
  operation?: 'upsert' | 'delete';
};

/**
 * Last statement of a multi-row local transaction: queue its sync ops in the
 * same transaction as the data writes (the scope must include `syncMeta`,
 * `syncQueue` and `syncRecordMeta`). Returns whether that settled it; if not,
 * pass the result to `finishSinkAfterCommit`, which falls back to the old
 * post-commit enqueue.
 */
export async function trackSinkInTransaction(sink: SinkOp[]): Promise<boolean> {
  if (!sink.length) return true;
  return trackLocalMutationsInTransaction(sink);
}

/** After the transaction commits: nudge the engine, or enqueue the old way. */
export function finishSinkAfterCommit(sink: SinkOp[], tracked: boolean): void {
  if (!tracked) notifySyncMany(sink);
  else if (sink.length) requestSyncAfterCommit();
}
