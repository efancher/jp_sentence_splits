// What the device's IndexedDB looks like, for slow-page reports: a one-row read's round trip says whether the
// queue is backed up right now, and table sizes say how much a slow query had to wade through.

import { getDb } from '../db/database';
import { getSyncProgress } from '../sync/progress';

/** The tables the Reader and review queries read most, so their sizes explain a slow step. */
const SIZED_TABLES = [
  'studyItems',
  'sentences',
  'bookSentences',
  'sentenceVocabulary',
  'vocabularyItems',
  'sentenceGrammar',
  'sentenceAudio',
  'sentenceLearningEvents',
  'syncQueue',
];

/** The whole-table reads behind the word-strength scan, timed one at a time (see `probeTableReads`). */
const READ_PROBE_TABLES = ['reviews', 'sentenceLearningEvents', 'studyItems', 'sentenceVocabulary', 'vocabularyItems'] as const;

export interface TableReadProbe {
  rows: number;
  ms: number;
  /** Whether a sync cycle was running when this read started: separates "slow table" from "queued behind sync". */
  syncRunning: boolean;
}

export interface StorageSnapshot {
  /**
   * Published piece by piece, so a report taken while IndexedDB is backed up still shows how far the
   * snapshot got instead of nothing: `running` until the counts and probes finish.
   */
  state: 'running' | 'done' | 'failed';
  tableCounts: Record<string, number>;
  /** How long each table's count took; a count is an index walk, so a slow one means the queue, not the table. */
  countMs: Record<string, number>;
  /** `navigator.storage.persisted()`: false means iOS may evict the whole database under storage pressure. */
  persisted?: boolean;
  /** Timed `toArray()` of the tables the strength scan reads, run once per session (`probeTableReads`). */
  tableReadMs?: Record<string, TableReadProbe>;
  /** `navigator.storage.estimate()`, in MB; browsers may round or withhold it. */
  usageMb?: number;
  quotaMb?: number;
  /** Same 20 rows fetched three ways, so a report shows which access pattern this device is slow at. */
  lookupProbeMs?: { anyOf: number; scan: number; bulkGet: number };
  takenAt: string;
  /** How long the snapshot itself took; counting a busy table is slow too. */
  tookMs: number;
}

async function timed(work: () => Promise<unknown>): Promise<number> {
  const started = performance.now();
  await work();
  return Math.round(performance.now() - started);
}

/** 20 `sentenceVocabulary` rows by id via `where().anyOf()` (the Reader's old pattern), a whole-table read, and `bulkGet`. */
async function probeLookups(): Promise<StorageSnapshot['lookupProbeMs']> {
  const table = getDb().sentenceVocabulary;
  const sample = await table.limit(20).toArray();
  if (sample.length < 20) return undefined;
  const sentenceIds = [...new Set(sample.map((row) => row.sentenceId))];
  const ids = sample.map((row) => row.id);
  return {
    anyOf: await timed(() => table.where('sentenceId').anyOf(sentenceIds).toArray()),
    scan: await timed(() => table.toArray()),
    bulkGet: await timed(() => table.bulkGet(ids)),
  };
}

let snapshot: StorageSnapshot | undefined;
let refreshing: Promise<void> | undefined;

/** Round trip (ms) of one trivial IndexedDB read. */
export async function probeIdb(): Promise<number> {
  const started = performance.now();
  await getDb().settings.limit(1).toArray();
  return Math.round(performance.now() - started);
}

/** Recount tables in the background; at most one refresh runs at a time. */
export function refreshStorageSnapshot(): Promise<void> {
  refreshing ??= (async () => {
    const started = performance.now();
    // Each probe lands in `snapshot` as it finishes; the read probe's results are carried over.
    const next: StorageSnapshot = {
      state: 'running',
      tableCounts: {},
      countMs: {},
      tableReadMs: snapshot?.tableReadMs,
      takenAt: new Date().toISOString(),
      tookMs: 0,
    };
    const publish = () => {
      next.tookMs = Math.round(performance.now() - started);
      snapshot = { ...next, tableReadMs: snapshot?.tableReadMs ?? next.tableReadMs };
    };
    publish();
    try {
      const db = getDb();
      await Promise.all(
        SIZED_TABLES.filter((name) => db.tables.some((table) => table.name === name)).map(async (name) => {
          const begin = performance.now();
          next.tableCounts[name] = await (name === 'sentenceAudio' ? db.sentenceAudio : db.table(name)).count();
          next.countMs[name] = Math.round(performance.now() - begin);
          publish();
        }),
      );
      const estimate = await navigator.storage?.estimate?.().catch(() => undefined);
      next.usageMb = estimate?.usage === undefined ? undefined : Math.round(estimate.usage / 1_048_576);
      next.quotaMb = estimate?.quota === undefined ? undefined : Math.round(estimate.quota / 1_048_576);
      next.persisted = await navigator.storage?.persisted?.().catch(() => undefined);
      publish();
      next.lookupProbeMs = await probeLookups().catch(() => undefined);
      next.state = 'done';
      next.takenAt = new Date().toISOString();
      publish();
    } catch {
      // Diagnostics only: a failed count must not disturb the app.
      next.state = 'failed';
      publish();
    } finally {
      refreshing = undefined;
    }
  })();
  return refreshing;
}

let readProbeStarted = false;

/**
 * Times a whole-table read of each table the word-strength scan walks, one after another, once per
 * session. Row count and ms say whether a table is slow per row; `syncRunning` says whether sync was
 * competing at the time. The scan's own step timer only reports the five reads together.
 */
export async function probeTableReads(): Promise<void> {
  if (readProbeStarted) return;
  readProbeStarted = true;
  const db = getDb();
  const results: Record<string, TableReadProbe> = {};
  for (const name of READ_PROBE_TABLES) {
    if (!db.tables.some((table) => table.name === name)) continue;
    const syncRunning = getSyncProgress().running;
    const begin = performance.now();
    try {
      const rows = (await db.table(name).toArray()).length;
      results[name] = { rows, ms: Math.round(performance.now() - begin), syncRunning };
    } catch {
      return; // Diagnostics only.
    }
    snapshot = {
      ...(snapshot ?? { state: 'running', tableCounts: {}, countMs: {}, takenAt: new Date().toISOString(), tookMs: 0 }),
      tableReadMs: { ...results },
    };
  }
}

/** Lets a test run the once-per-session probe again. */
export function resetStorageDiagnosticsForTests(): void {
  snapshot = undefined;
  readProbeStarted = false;
}

export function getStorageSnapshot(): StorageSnapshot | undefined {
  return snapshot;
}
