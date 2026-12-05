import { describe, expect, it } from 'vitest';

import type { BookSentence, SentenceAudio } from '../src/domain/types';
import {
  bookSentenceToRemote,
  remoteToBookSentence,
  remoteToReferenceAudio,
  sentenceAudioToReferenceMeta,
} from '../src/sync/mappers';

describe('per-book sync fields', () => {
  const membership: BookSentence = {
    id: 'bs1',
    bookId: 'b1',
    sentenceId: 's1',
    position: 0,
    status: 'new',
    addedAt: '2026-12-05T00:00:00.000Z',
    translation: 'Springtime has come.',
  };

  it('round-trips the book translation override', () => {
    const remote = bookSentenceToRemote(membership, 'owner', 1);
    expect(remote.translation).toBe('Springtime has come.');
    expect(remoteToBookSentence(remote).translation).toBe('Springtime has come.');
  });

  it('writes null and reads back undefined when there is no override', () => {
    const remote = bookSentenceToRemote({ ...membership, translation: undefined }, 'owner', 1);
    expect(remote.translation).toBeNull();
    expect(remoteToBookSentence(remote).translation).toBeUndefined();
  });

  it('keeps the audio bookId, preferring the clip over the fallback', () => {
    const audio = {
      id: 'a1',
      sentenceId: 's1',
      sourceId: 'src',
      sourceSentenceId: 'x',
      sourceTitle: 't',
      mimeType: 'audio/mp4',
      durationMs: 1,
      startMs: 0,
      endMs: 1,
      importedAt: '2026-12-05T00:00:00.000Z',
      bookId: 'own',
      blob: new Blob(['x']),
    } as SentenceAudio;
    expect(sentenceAudioToReferenceMeta(audio, 'other').bookId).toBe('own');
    expect(
      sentenceAudioToReferenceMeta({ ...audio, bookId: undefined }, 'other').bookId,
    ).toBe('other');
    expect(
      remoteToReferenceAudio({ id: 'a1', mime_type: 'audio/mp4', book_id: 'own' }).bookId,
    ).toBe('own');
  });
});
