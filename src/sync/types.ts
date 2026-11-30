/** Synchronizable entity names matching Postgres table names. */
export type SyncEntity =
  | 'books'
  | 'sentences'
  | 'book_sentences'
  | 'analyses'
  | 'import_batches'
  | 'inbox'
  | 'reference_audio'
  | 'study_items'
  | 'reviews'
  | 'vocabulary_items'
  | 'sentence_vocabulary'
  | 'kanji'
  | 'vocabulary_kanji'
  | 'vocabulary_confusions'
  | 'card_issue_reports'
  | 'grammar_patterns'
  | 'sentence_grammar'
  | 'grammar_relationships'
  | 'planner_sessions'
  | 'sync_issue_reports'
  | 'chunk_issue_reports'
  | 'pitch_drill_attempts'
  | 'review_trouble_logs'
  | 'sentence_learning_events'
  | 'gloss_decisions'
  | 'clause_question_feedback'
  | 'named_podcast_feeds'
  | 'mining_imports'
  | 'sentence_extras'
  | 'settings';

export type SyncOperationType = 'upsert' | 'delete';

/** Tables dropped from Supabase: leftover sync events for them are ignored on pull. */
export const RETIRED_SYNC_ENTITIES: ReadonlySet<string> = new Set(['game_rounds']);

export type SyncStatus =
  | 'local_only'
  | 'signed_out'
  | 'offline'
  | 'syncing'
  | 'synced'
  | 'pending'
  | 'error'
  | 'conflict';

export interface SyncQueueItem {
  id: string;
  entity: SyncEntity;
  recordId: string;
  operation: SyncOperationType;
  /** Remote version expected at push time (null for first insert). */
  expectedVersion: number | null;
  payload: unknown;
  localTimestamp: string;
  retryCount: number;
  lastError?: string;
}

export interface SyncRecordMeta {
  /** Composite key: `${entity}:${recordId}` */
  key: string;
  entity: SyncEntity;
  recordId: string;
  /**
   * Local generation counter (bumps on every local edit).
   * Not used for optimistic-lock checks against the cloud.
   */
  version: number;
  /**
   * Last cloud version this device successfully synced (push or pull).
   * Push optimistic locks use this value. Falls back to `version` for
   * records written before this field existed.
   */
  syncedVersion?: number;
  deletedAt?: string;
  updatedAt: string;
}

export interface SyncConflict {
  id: string;
  entity: SyncEntity;
  recordId: string;
  localPayload: unknown;
  remotePayload: unknown;
  localVersion: number;
  remoteVersion: number;
  createdAt: string;
  resolvedAt?: string;
  resolution?: 'keep_local' | 'keep_remote' | 'duplicate' | 'merge' | 'auto_noop';
}

export interface SyncMetaState {
  id: 'sync';
  clientId: string;
  userId?: string;
  /**
   * True once this device has held a session, cleared only by an explicit
   * sign-out. Unlike `userId` (cleared on any SIGNED_OUT event, including an
   * expired refresh token), it survives involuntary session loss so
   * SignedOutGate can tell "was signed in, lost it" from "never signed in".
   */
  wasSignedIn?: boolean;
  lastPullEventId: number;
  lastSyncAt?: string;
  lastError?: string;
  migrationChoice?: 'upload' | 'keep_local' | 'replace_cloud' | 'skipped';
  syncReferenceAudio: boolean;
  wifiOnlyAudioDownload: boolean;
  /**
   * `sync_events` ids that a past pull declined to apply for a *transient*
   * reason (local pending write, open conflict, or record-meta that looked
   * newer than the event) — re-checked at the start of every subsequent pull
   * so a momentary skip can't become a permanent missing row. Cleared as each
   * one applies (or is confirmed obsolete). Capped; see MAX_DEFERRED_PULL_EVENTS.
   */
  deferredPullEventIds?: number[];
}

export const SYNC_SCHEMA_VERSION = 1;

export const SYNCABLE_ENTITIES: readonly SyncEntity[] = [
  'books',
  'sentences',
  'book_sentences',
  'analyses',
  'import_batches',
  'inbox',
  'reference_audio',
  'study_items',
  'reviews',
  'vocabulary_items',
  'sentence_vocabulary',
  'kanji',
  'vocabulary_kanji',
  'card_issue_reports',
] as const;
