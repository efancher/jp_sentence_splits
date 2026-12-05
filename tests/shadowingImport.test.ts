import { strToU8, zipSync } from 'fflate';
import { beforeEach, describe, expect, it } from 'vitest';

import { resetDbForTests } from '../src/db/database';
import {
  commitShadowingPackageImport,
  getDb,
  reorderBookSentences,
  saveAnalysis,
  setBookSentenceStatus,
} from '../src/db/repository';
import { createId } from '../src/lib/ids';
import { normalizeSentenceKey } from '../src/lib/normalize';
import { pickSentenceAudio, withBookTranslation } from '../src/lib/bookScoped';
import {
  buildShadowingPreview,
  parseShadowingPackage,
  type ShadowingAudioDraft,
  type ShadowingSentenceInput,
} from '../src/lib/shadowingImport';

const SOURCE_ID = 'source-video-1';
const FIRST_SENTENCE_ID = 'source-sentence-1';
const SECOND_SENTENCE_ID = 'source-sentence-2';

interface PackageOptions {
  format?: string;
  includeAudio?: boolean;
  firstEnglish?: string;
  // When true, the sentences.json array lists the later clip first so timeline
  // ordering (by startMs) must reorder it ahead of the array sequence.
  outOfOrderTimeline?: boolean;
  // Distinct source so the same sentences import as a second book.
  sourceId?: string;
  title?: string;
}

function shadowingPackageFile(options: PackageOptions = {}): File {
  const firstStartMs = options.outOfOrderTimeline ? 6_000 : 1_250;
  const firstEndMs = options.outOfOrderTimeline ? 7_500 : 3_500;
  const secondStartMs = options.outOfOrderTimeline ? 1_250 : 3_500;
  const secondEndMs = options.outOfOrderTimeline ? 3_500 : 5_100;
  const sentences = [
    {
      id: FIRST_SENTENCE_ID,
      japanese: '暖かい春がやって来ました。',
      reading: 'あたたかいはるがやってきました。',
      english: options.firstEnglish ?? 'Warm spring has arrived.',
      startMs: firstStartMs,
      endMs: firstEndMs,
      tags: ['spring'],
      transcriptStatus: 'manually-corrected',
      audio: {
        path: 'audio/sentence-001.m4a',
        mimeType: 'audio/mp4',
        durationMs: 2_250,
      },
    },
    {
      id: SECOND_SENTENCE_ID,
      japanese: '桜も咲いています。',
      english: 'The cherry blossoms are blooming too.',
      startMs: secondStartMs,
      endMs: secondEndMs,
      tags: [],
      transcriptStatus: 'verified',
      audio: {
        path: 'audio/sentence-002.m4a',
        mimeType: 'audio/mp4',
        durationMs: 1_600,
      },
    },
  ];
  const files: Record<string, Uint8Array> = {
    'manifest.json': strToU8(
      JSON.stringify({
        format: options.format ?? 'japanese-shadowing-package',
        version: 1,
        createdAt: '2026-07-19T12:00:00Z',
        generator: { name: 'shadowmine', version: '0.1.0' },
      }),
    ),
    'source.json': strToU8(
      JSON.stringify({
        id: options.sourceId ?? SOURCE_ID,
        type: 'youtube',
        url: 'https://www.youtube.com/watch?v=example',
        videoId: 'example',
        title: options.title ?? 'Spring Video',
        channel: 'Japanese Channel',
        durationMs: 10_000,
      }),
    ),
    'sentences.json': strToU8(JSON.stringify(sentences)),
  };
  if (options.includeAudio !== false) {
    files['audio/sentence-001.m4a'] = new Uint8Array([1, 2, 3, 4]);
    files['audio/sentence-002.m4a'] = new Uint8Array([5, 6, 7]);
  }
  return new File([zipSync(files)], 'spring.shadowing.zip', {
    type: 'application/zip',
  });
}

describe('shadowing project import', () => {
  beforeEach(() => {
    resetDbForTests(`shadowing-${createId('db')}`);
  });

  it('validates the package and preserves source sentence order and audio', async () => {
    const preview = await parseShadowingPackage(shadowingPackageFile());

    expect(preview.source.title).toBe('Spring Video');
    expect(preview.source.channel).toBe('Japanese Channel');
    expect(preview.counts.totalRows).toBe(2);
    expect(preview.counts.uniqueSentences).toBe(2);
    expect(preview.drafts.map((item) => item.draft.japanese)).toEqual([
      '暖かい春がやって来ました。',
      '桜も咲いています。',
    ]);
    expect(preview.drafts[0]?.draft.readingOnly).toBe(
      'あたたかいはるがやってきました。',
    );
    expect(preview.drafts[0]?.draft.translation).toBe(
      'Warm spring has arrived.',
    );
    expect(preview.audioDrafts).toHaveLength(2);
    expect(preview.audioBytes).toBe(7);
    expect(preview.audioDrafts[0]?.startMs).toBe(1_250);
  });

  it('rejects unsupported packages and missing referenced audio', async () => {
    await expect(
      parseShadowingPackage(
        shadowingPackageFile({ format: 'some-other-package' }),
      ),
    ).rejects.toThrow(/Unsupported shadowing package manifest/);
    await expect(
      parseShadowingPackage(
        shadowingPackageFile({ includeAudio: false }),
      ),
    ).rejects.toThrow(/missing audio\/sentence-001\.m4a/);
  });

  it('creates a source-linked book and stores native clips', async () => {
    const preview = await parseShadowingPackage(shadowingPackageFile());
    const result = await commitShadowingPackageImport(preview);
    const db = getDb();
    const book = await db.books.get(result.bookId);
    const memberships = await db.bookSentences
      .where('bookId')
      .equals(result.bookId)
      .sortBy('position');
    const sentences = await db.sentences.bulkGet(
      memberships.map((item) => item.sentenceId),
    );
    const audio = await db.sentenceAudio.toArray();

    expect(result.refreshed).toBe(false);
    expect(book).toMatchObject({
      title: 'Spring Video',
      subtitle: 'Japanese Channel',
      sourceKey: `shadowing:${SOURCE_ID}`,
      sourceUrl: 'https://www.youtube.com/watch?v=example',
    });
    expect(sentences.map((sentence) => sentence?.japanese)).toEqual([
      '暖かい春がやって来ました。',
      '桜も咲いています。',
    ]);
    // One chapter holds every sentence, so per-chapter AI extras have somewhere to attach.
    expect(result.chapterId).toBeTruthy();
    expect(book?.chapters.map((chapter) => chapter.id)).toEqual([result.chapterId]);
    expect(memberships.every((item) => item.chapterId === result.chapterId)).toBe(true);
    expect(audio).toHaveLength(2);
    // fake-indexeddb/jsdom does not structured-clone Blob internals, but the
    // record and MIME metadata still prove the audio association was stored.
    expect(audio[0]?.mimeType).toBe('audio/mp4');
    expect(audio[0]?.blob).toBeTruthy();
    expect(audio.map((item) => item.sourceSentenceId).sort()).toEqual([
      FIRST_SENTENCE_ID,
      SECOND_SENTENCE_ID,
    ]);
  });

  it('refreshes the same project idempotently and preserves study work', async () => {
    const firstPreview = await parseShadowingPackage(shadowingPackageFile());
    const first = await commitShadowingPackageImport(firstPreview);
    const db = getDb();
    const membership = (
      await db.bookSentences.where('bookId').equals(first.bookId).sortBy('position')
    )[0]!;
    await setBookSentenceStatus(
      first.bookId,
      membership.sentenceId,
      'needs_review',
    );
    await saveAnalysis(
      membership.sentenceId,
      [
        {
          id: 'chunk-1',
          order: 0,
          japanese: '暖かい春がやって来ました。',
          role: 'engine',
          literalEnglish: 'warm spring arrived',
        },
      ],
      'Keep this analysis',
    );

    const existing = await db.sentences.toArray();
    const secondPreview = await parseShadowingPackage(
      shadowingPackageFile({ firstEnglish: 'Springtime has come.' }),
      existing,
    );
    const second = await commitShadowingPackageImport(secondPreview);

    expect(second.refreshed).toBe(true);
    expect(second.bookId).toBe(first.bookId);
    expect(await db.books.count()).toBe(1);
    expect(await db.sentences.count()).toBe(2);
    expect(await db.sentenceAudio.count()).toBe(2);
    expect(
      (await db.bookSentences.get(membership.id))?.status,
    ).toBe('needs_review');
    expect((await db.analyses.get(membership.sentenceId))?.notes).toBe(
      'Keep this analysis',
    );
  });

  it('keeps clips and differing translations per book when a sentence is shared', async () => {
    const db = getDb();
    const first = await commitShadowingPackageImport(
      await parseShadowingPackage(shadowingPackageFile()),
    );
    const secondPreview = await parseShadowingPackage(
      shadowingPackageFile({
        sourceId: 'source-video-2',
        title: 'Second Video',
        firstEnglish: 'Springtime has come.',
      }),
      await db.sentences.toArray(),
    );
    const second = await commitShadowingPackageImport(secondPreview);

    expect(second.bookId).not.toBe(first.bookId);
    // The sentence row is shared and keeps the first translation.
    expect(await db.sentences.count()).toBe(2);
    const sentenceId = (
      await db.bookSentences.where('bookId').equals(first.bookId).sortBy('position')
    )[0]!.sentenceId;
    const shared = (await db.sentences.get(sentenceId))!;
    expect(shared.translation).toBe('Warm spring has arrived.');

    const memberships = await db.bookSentences.where('sentenceId').equals(sentenceId).toArray();
    const firstMembership = memberships.find((m) => m.bookId === first.bookId)!;
    const secondMembership = memberships.find((m) => m.bookId === second.bookId)!;
    expect(firstMembership.translation).toBeUndefined();
    expect(secondMembership.translation).toBe('Springtime has come.');
    expect(withBookTranslation(shared, secondMembership).translation).toBe('Springtime has come.');

    // Each book has its own clip for the shared sentence.
    const clips = await db.sentenceAudio.where('sentenceId').equals(sentenceId).toArray();
    expect(clips).toHaveLength(2);
    expect(new Set(clips.map((c) => c.bookId))).toEqual(new Set([first.bookId, second.bookId]));
    expect(pickSentenceAudio(clips, first.bookId)?.bookId).toBe(first.bookId);
    expect(pickSentenceAudio(clips, second.bookId)?.bookId).toBe(second.bookId);
  });

  it('orders drafts by clip start time even when the array is out of order', async () => {
    const preview = await parseShadowingPackage(
      shadowingPackageFile({ outOfOrderTimeline: true }),
    );

    expect(preview.drafts.map((item) => item.draft.japanese)).toEqual([
      '桜も咲いています。',
      '暖かい春がやって来ました。',
    ]);
  });

  it('restores package order on reimport after a manual reorder', async () => {
    const firstPreview = await parseShadowingPackage(shadowingPackageFile());
    const first = await commitShadowingPackageImport(firstPreview);
    const db = getDb();

    const original = await db.bookSentences
      .where('bookId')
      .equals(first.bookId)
      .sortBy('position');
    const firstMembership = original[0]!;

    // Simulate the user manually reordering the book, then giving one sentence
    // study status + analysis that must survive the reimport.
    await reorderBookSentences(
      first.bookId,
      [...original].reverse().map((item) => item.sentenceId),
    );
    await setBookSentenceStatus(
      first.bookId,
      firstMembership.sentenceId,
      'needs_review',
    );
    await saveAnalysis(
      firstMembership.sentenceId,
      [
        {
          id: 'chunk-1',
          order: 0,
          japanese: '暖かい春がやって来ました。',
          role: 'engine',
          literalEnglish: 'warm spring arrived',
        },
      ],
      'Keep this analysis',
    );

    const reversed = await db.bookSentences
      .where('bookId')
      .equals(first.bookId)
      .sortBy('position');
    expect(reversed.map((item) => item.sentenceId)).toEqual(
      [...original].reverse().map((item) => item.sentenceId),
    );

    const existing = await db.sentences.toArray();
    const secondPreview = await parseShadowingPackage(
      shadowingPackageFile(),
      existing,
    );
    const second = await commitShadowingPackageImport(secondPreview);

    expect(second.refreshed).toBe(true);
    const restored = await db.bookSentences
      .where('bookId')
      .equals(second.bookId)
      .sortBy('position');
    const restoredSentences = await db.sentences.bulkGet(
      restored.map((item) => item.sentenceId),
    );
    expect(restoredSentences.map((sentence) => sentence?.japanese)).toEqual([
      '暖かい春がやって来ました。',
      '桜も咲いています。',
    ]);
    expect(
      (await db.bookSentences.get(firstMembership.id))?.status,
    ).toBe('needs_review');
    expect((await db.analyses.get(firstMembership.sentenceId))?.notes).toBe(
      'Keep this analysis',
    );
  });

  it('builds and commits a preview without a zip (YouTube-mining flow)', async () => {
    const sentences: ShadowingSentenceInput[] = [
      {
        id: 'sentence-001-mined',
        japanese: '今日は晴れです。',
        reading: 'きょうははれです。',
        english: 'It is sunny today.',
        startMs: 0,
        endMs: 1500,
        tags: [],
        transcriptStatus: 'manually-corrected',
      },
    ];
    const audioDrafts: ShadowingAudioDraft[] = [
      {
        sourceSentenceId: 'sentence-001-mined',
        normalizedKey: normalizeSentenceKey('今日は晴れです。'),
        path: 'clips/sentence-001-mined.m4a',
        mimeType: 'audio/mp4',
        durationMs: 1800,
        startMs: 0,
        endMs: 1500,
        blob: new Blob(['fake-clip'], { type: 'audio/mp4' }),
      },
    ];

    const preview = buildShadowingPreview(
      {
        id: 'source-vid999',
        type: 'youtube',
        url: 'https://www.youtube.com/watch?v=vid999',
        videoId: 'vid999',
        title: 'Mined Video',
        channel: 'Mined Channel',
      },
      {
        format: 'japanese-shadowing-package',
        version: 2,
        createdAt: '2026-08-23T00:00:00Z',
        generator: { name: 'jp-sentence-splits-youtube-mining', version: '1' },
      },
      sentences,
      audioDrafts,
      [],
    );

    expect(preview.counts.newSentences).toBe(1);
    expect(preview.drafts[0]?.draft.japanese).toBe('今日は晴れです。');

    const result = await commitShadowingPackageImport(preview);
    expect(result.bookId).toBeTruthy();

    const book = await getDb().books.get(result.bookId);
    expect(book?.title).toBe('Mined Video');

    const storedSentence = await getDb().sentences
      .where('normalizedKey')
      .equals(audioDrafts[0]!.normalizedKey)
      .first();
    expect(storedSentence?.translation).toBe('It is sunny today.');

    const audioRows = await getDb().sentenceAudio
      .where('sourceId')
      .equals('source-vid999')
      .toArray();
    expect(audioRows).toHaveLength(1);
    expect(audioRows[0]?.sentenceId).toBe(storedSentence?.id);
  });

  it('flags a repeated sentence whose second occurrence disagrees', () => {
    const common = {
      japanese: 'そうですね。',
      reading: 'そうですね。',
      startMs: 0,
      endMs: 1000,
      tags: [] as string[],
      transcriptStatus: 'manually-corrected' as const,
    };
    const sentences: ShadowingSentenceInput[] = [
      { ...common, id: 's-1', english: 'That is right.', startMs: 0, endMs: 1000 },
      { ...common, id: 's-2', english: 'I agree.', startMs: 5000, endMs: 6000 },
    ];

    const preview = buildShadowingPreview(
      {
        id: 'source-vid-dup',
        type: 'youtube',
        url: 'https://www.youtube.com/watch?v=dup',
        videoId: 'dup',
        title: 'Repeats',
        channel: 'C',
      },
      {
        format: 'japanese-shadowing-package',
        version: 2,
        createdAt: '2026-09-01T00:00:00Z',
        generator: { name: 'jp-sentence-splits-youtube-mining', version: '1' },
      },
      sentences,
      [],
      [],
    );

    expect(preview.counts.uniqueSentences).toBe(1);
    expect(preview.repeatedOccurrenceCount).toBe(1);
    expect(preview.counts.conflictCount).toBe(1);
    const conflict = preview.drafts[0]?.draft.conflicts[0];
    expect(conflict).toMatchObject({
      field: 'translation',
      preferred: 'That is right.',
      alternatives: ['I agree.'],
    });
  });
});
