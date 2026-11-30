import { APP_VERSION, BACKUP_FORMAT_VERSION } from '../appConfig';
import { backupSchema, type BackupPayload } from '../domain/schemas';
import type {
  AppSettings,
  Book,
  BookSentence,
  GrammarPattern,
  GrammarRelationship,
  ImportBatch,
  InboxMembership,
  Kanji,
  PlannerSession,
  Review,
  Sentence,
  SentenceAnalysis,
  SentenceGrammar,
  SentenceVocabulary,
  StudyItem,
  VocabularyItem,
  VocabularyKanji,
} from '../domain/types';
import { hashString } from './ids';

export interface BackupBundle {
  books: Book[];
  sentences: Sentence[];
  bookSentences: BookSentence[];
  analyses: SentenceAnalysis[];
  importBatches: ImportBatch[];
  inbox: InboxMembership[];
  studyItems: StudyItem[];
  reviews: Review[];
  vocabularyItems: VocabularyItem[];
  sentenceVocabulary: SentenceVocabulary[];
  kanji: Kanji[];
  vocabularyKanji: VocabularyKanji[];
  grammarPatterns: GrammarPattern[];
  sentenceGrammar: SentenceGrammar[];
  grammarRelationships: GrammarRelationship[];
  plannerSessions: PlannerSession[];
  settings: AppSettings;
}

export function buildBackupPayload(bundle: BackupBundle): BackupPayload {
  const payload: BackupPayload = {
    formatVersion: BACKUP_FORMAT_VERSION,
    appVersion: APP_VERSION,
    exportedAt: new Date().toISOString(),
    counts: {
      books: bundle.books.length,
      sentences: bundle.sentences.length,
      bookSentences: bundle.bookSentences.length,
      analyses: bundle.analyses.length,
      importBatches: bundle.importBatches.length,
      inbox: bundle.inbox.length,
      studyItems: bundle.studyItems.length,
      reviews: bundle.reviews.length,
      vocabularyItems: bundle.vocabularyItems.length,
      sentenceVocabulary: bundle.sentenceVocabulary.length,
      kanji: bundle.kanji.length,
      vocabularyKanji: bundle.vocabularyKanji.length,
      grammarPatterns: bundle.grammarPatterns.length,
      sentenceGrammar: bundle.sentenceGrammar.length,
      grammarRelationships: bundle.grammarRelationships.length,
      plannerSessions: bundle.plannerSessions.length,
    },
    books: bundle.books,
    sentences: bundle.sentences,
    bookSentences: bundle.bookSentences,
    analyses: bundle.analyses,
    importBatches: bundle.importBatches,
    inbox: bundle.inbox,
    studyItems: bundle.studyItems,
    reviews: bundle.reviews,
    vocabularyItems: bundle.vocabularyItems,
    sentenceVocabulary: bundle.sentenceVocabulary,
    kanji: bundle.kanji,
    vocabularyKanji: bundle.vocabularyKanji,
    grammarPatterns: bundle.grammarPatterns,
    sentenceGrammar: bundle.sentenceGrammar,
    grammarRelationships: bundle.grammarRelationships,
    plannerSessions: bundle.plannerSessions,
    settings: bundle.settings,
  };
  const checksum = hashString(
    JSON.stringify({
      ...payload,
      checksum: undefined,
    }),
  );
  return { ...payload, checksum };
}

export function parseBackupJson(raw: string): {
  ok: true;
  data: BackupPayload;
} | {
  ok: false;
  errors: string[];
} {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, errors: ['Backup file is not valid JSON.'] };
  }

  const result = backupSchema.safeParse(json);
  if (!result.success) {
    return {
      ok: false,
      errors: result.error.issues.map(
        (issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`,
      ),
    };
  }
  return { ok: true, data: result.data };
}
