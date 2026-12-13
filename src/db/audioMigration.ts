import { getDb } from './database';
import { migrateLegacySentenceAudio } from './audioDatabase';

/**
 * Startup step: move clips still in the main database's legacy store into the audio database (see
 * audioDatabase.ts). Quick no-op once done. `onProgress` lets the caller show a message on the first run, when
 * hundreds of MB move.
 */
export async function ensureAudioDatabaseMigrated(onProgress?: (remaining: number, total: number) => void): Promise<void> {
  await migrateLegacySentenceAudio(getDb(), onProgress);
}
