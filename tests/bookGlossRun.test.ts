import { describe, expect, it } from 'vitest';

import { emptyAssistRunState } from '../src/lib/assistRun';
import { MAX_CONSECUTIVE_GLOSS_FAILURES, runBookGlossPipeline } from '../src/lib/bookGlossRun';

const sentences = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, japanese: `文${id}`, words: [{ expression: id }] }));

describe('book gloss run pipeline', () => {
  it('stores one reply per sentence and skips ones already done on resume', async () => {
    const state = emptyAssistRunState();
    state.extraReplies = { a: '[]' };
    const asked: string[] = [];
    await runBookGlossPipeline({
      spec: { glossSentences: sentences, concurrency: 2 },
      state,
      run: async (prompt) => {
        asked.push(prompt);
        return { reply: '[]', backend: 'x' };
      },
      save: () => {},
      isCancelled: () => false,
    });
    expect(state.status).toBe('done');
    expect(asked).toHaveLength(4);
    expect(Object.keys(state.extraReplies).sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('fails after repeated consecutive errors, keeping what finished', async () => {
    const state = emptyAssistRunState();
    let calls = 0;
    await runBookGlossPipeline({
      spec: { glossSentences: sentences },
      state,
      run: async () => {
        calls += 1;
        if (calls === 1) return { reply: '[]', backend: null };
        throw new Error('out of credits');
      },
      save: () => {},
      isCancelled: () => false,
    });
    expect(state.status).toBe('failed');
    expect(state.failure).toContain('out of credits');
    expect(Object.keys(state.extraReplies)).toHaveLength(1);
    expect(calls).toBe(1 + MAX_CONSECUTIVE_GLOSS_FAILURES);
  });

  it('reports cancelled when stopped', async () => {
    const state = emptyAssistRunState();
    await runBookGlossPipeline({
      spec: { glossSentences: sentences },
      state,
      run: async () => ({ reply: '[]', backend: null }),
      save: () => {},
      isCancelled: () => true,
    });
    expect(state.status).toBe('cancelled');
  });
});
