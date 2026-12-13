// Reference-audio clips live in their own IndexedDB database. A ~900MB blob table inside the main database made
// every blob read, write and scan share the main database's transaction queue, so audio loads stalled ordinary
// reads (and the reverse) on iPhone. Separate databases get separate queues.
import Dexie, { type EntityTable } from 'dexie';

import type { SentenceAudio } from '../domain/types';

/** Same index set the table had inside the main database. */
export const SENTENCE_AUDIO_STORE = 'id, sentenceId, sourceId, [sourceId+sourceSentenceId], importedAt';

export const AUDIO_DB_SUFFIX = '-audio';

export class AudioDatabase extends Dexie {
  sentenceAudio!: EntityTable<SentenceAudio, 'id'>;

  constructor(name: string) {
    super(name);
    this.version(1).stores({ sentenceAudio: SENTENCE_AUDIO_STORE });
  }
}

/** The main database name an audio database belongs to, or null when `dbName` isn't an audio database. */
export function mainDbNameOfAudioDb(dbName: string): string | null {
  return dbName.endsWith(AUDIO_DB_SUFFIX) ? dbName.slice(0, -AUDIO_DB_SUFFIX.length) : null;
}

const MIGRATE_CHUNK_ROWS = 60;

/** Minimal shape of the main database the migration needs (kept structural to avoid an import cycle). */
interface LegacyHost {
  audio: AudioDatabase;
  open(): Promise<unknown>;
  table(name: string): { count(): Promise<number>; limit(n: number): { toArray(): Promise<SentenceAudio[]> }; bulkDelete(keys: string[]): Promise<void> };
}

/**
 * One-time move of the clips still stored in the main database's legacy `sentenceAudio` store into the audio
 * database. Chunked and resumable: each chunk is written to the new database before it is deleted from the old
 * one, so an interrupted run (iOS killing the page) just continues next launch, and a clip is never in neither.
 * Resolves with the number of rows moved; throws on failure (the app must not start half-migrated).
 */
export async function migrateLegacySentenceAudio(
  db: LegacyHost,
  onProgress?: (remaining: number, total: number) => void,
): Promise<number> {
  await db.open();
  const legacy = db.table('sentenceAudio');
  const total = await legacy.count();
  if (total === 0) return 0;
  let moved = 0;
  onProgress?.(total, total);
  for (;;) {
    const rows = await legacy.limit(MIGRATE_CHUNK_ROWS).toArray();
    if (rows.length === 0) break;
    await db.audio.sentenceAudio.bulkPut(rows);
    await legacy.bulkDelete(rows.map((row) => row.id));
    moved += rows.length;
    onProgress?.(Math.max(total - moved, 0), total);
  }
  return moved;
}
