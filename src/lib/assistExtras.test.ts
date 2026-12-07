import { describe, expect, it, vi } from 'vitest';

import {
  buildExtraPrompt,
  MAX_REPAIR_ROUNDS,
  mergeExtraReplies,
  planExtraTasks,
  runExtraTasks,
  validateExtraReply,
  type ExtrasSentence,
} from './assistExtras';
import { MAX_ATTEMPTS_PER_CHUNK } from './assistChunks';

const sentences: ExtrasSentence[] = Array.from({ length: 6 }, (_, i) => ({
  handle: i + 1,
  japanese: `文${i + 1}。`,
  translation: `Sentence ${i + 1}.`,
}));
const only = (kind: string) => ({ [kind]: true });

describe('planExtraTasks', () => {
  it('splits per-sentence extras into ranges and keeps targets as one whole-episode task', () => {
    const tasks = planExtraTasks(sentences, { structure: true, targets: true }, 4);
    expect(tasks.map((t) => t.id)).toEqual(['structure:1-4', 'structure:5-6', 'targets:1-6']);
  });

  it('shows context sentences around a range but marks them', () => {
    const tasks = planExtraTasks(sentences, only('structure'), 3);
    const prompt = buildExtraPrompt(tasks[1]!, sentences);
    expect(prompt).toContain('(context) S3 ');
    expect(prompt).toContain('\nS4 文4。 || Sentence 4.');
    expect(prompt).toContain('Work on ONLY S4 to S6');
    expect(prompt).not.toContain('PART 1');
    expect(prompt).not.toContain('STRUCTURE THESE');
  });

  it('tells grammar replies to head sections with the S-number, not a count from 1', () => {
    const tasks = planExtraTasks(sentences, only('grammar'), 3);
    const prompt = buildExtraPrompt(tasks[1]!, sentences);
    expect(prompt).toContain('(N = the S-number shown, e.g. "=== Sentence 4 ===", never a count from 1)');
    expect(prompt).toContain('\n=== Sentence 4 ===\nPATTERN:');
    expect(prompt).not.toContain('=== Sentence 1 ===');
  });
});

describe('validateExtraReply', () => {
  const [structure] = planExtraTasks(sentences, only('structure'));
  const [walk] = planExtraTasks(sentences, only('walkthroughs'));
  const [comp] = planExtraTasks(sentences, only('comprehension'));

  it('flags structure output that stops before the last sentence', () => {
    expect(validateExtraReply(structure!, 'S1 | 文 | topic | x\nS5 | 文 | verb | y')).toMatch(/S6/);
    expect(validateExtraReply(structure!, 'S1 | 文 | topic | x\nS6 | 文 | verb | y')).toBeNull();
  });

  it('flags cut-off or non-JSON walkthroughs', () => {
    expect(validateExtraReply(walk!, '{"walkthroughs": {"S1": {}}}')).toMatch(/S6/);
    expect(validateExtraReply(walk!, '{"walkthroughs": {"S1": {}, "S6": {}}}')).toBeNull();
    expect(validateExtraReply(walk!, 'sorry')).toMatch(/not valid JSON \(No JSON/);
    expect(validateExtraReply(walk!, '{"version": 1}')).toMatch(/no "walkthroughs" object/);
    expect(validateExtraReply(walk!, '{"walkthroughs": {"S1": {"a": [}}')).toMatch(/not valid JSON \(.*JSON/);
  });

  it('wants the last sentence header for comprehension', () => {
    expect(validateExtraReply(comp!, '=== Sentence 1 ===\n1. a')).toMatch(/Sentence 6/);
    expect(validateExtraReply(comp!, '=== Sentence 6 ===\n*1. a')).toBeNull();
  });
});

describe('mergeExtraReplies', () => {
  it('merges JSON pieces into one pack and concatenates the text kinds', () => {
    const tasks = planExtraTasks(sentences, { walkthroughs: true, structure: true, targets: true }, 3);
    const replies: Record<string, string> = {
      'walkthroughs:1-3': '{"walkthroughs": {"S1": {"a": 1}}}',
      'walkthroughs:4-6': '```json\n{"walkthroughs": {"S4": {"b": 2}}}\n```',
      'structure:1-3': 'S1 | a | b | c',
      'structure:4-6': 'S4 | a | b | c',
      'targets:1-6': '{"targets": [{"label": "x"}]}',
    };
    const merged = mergeExtraReplies(tasks, replies);
    expect(JSON.parse(merged.pack)).toEqual({
      version: 1,
      targets: [{ label: 'x' }],
      walkthroughs: { S1: { a: 1 }, S4: { b: 2 } },
    });
    expect(merged.structure).toBe('S1 | a | b | c\nS4 | a | b | c');
    expect(merged.comprehension).toBe('');
  });
});

describe('runExtraTasks', () => {
  const base = {
    sentences,
    replies: {},
    onTaskDone: () => {},
    onProgress: () => {},
    isCancelled: () => false,
  };

  it('stops after the capped attempts and keeps finished pieces for a resume', async () => {
    const tasks = planExtraTasks(sentences, only('structure'), 3);
    const run = vi
      .fn()
      .mockResolvedValueOnce({ reply: 'S3 | a | b | c', backend: 'codex' })
      .mockRejectedValue(new Error('rate limited'));
    const first = await runExtraTasks({ ...base, tasks, run });
    // First piece, one failed fix-up ask for its unusable sentences, then the capped attempts on the second piece.
    expect(run).toHaveBeenCalledTimes(1 + 1 + MAX_ATTEMPTS_PER_CHUNK);
    expect(first.failure?.task.id).toBe('structure:4-6');
    expect(Object.keys(first.replies)).toEqual(['structure:1-3']);

    const run2 = vi.fn().mockResolvedValue({ reply: 'S6 | a | b | c', backend: 'claude' });
    const second = await runExtraTasks({
      ...base,
      tasks,
      replies: first.replies,
      run: run2,
    });
    // The piece itself, then the fix-up rounds for the sentences its reply left unusable.
    expect(run2).toHaveBeenCalledTimes(1 + MAX_REPAIR_ROUNDS);
    expect(second.failure).toBeNull();
  });
});

describe('runExtraTasks in parallel', () => {
  it('overlaps pieces up to the limit and keeps every finished piece', async () => {
    const tasks = planExtraTasks(sentences, only('structure'), 2);
    let inFlight = 0;
    let peak = 0;
    const done: string[] = [];
    const run = vi.fn(async (prompt: string) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      void prompt;
      return { reply: sentences.map((x) => `S${x.handle} | a | b | c`).join('\n'), backend: 'codex' };
    });
    const result = await runExtraTasks({
      sentences,
      replies: {},
      onProgress: () => {},
      isCancelled: () => false,
      tasks,
      run,
      concurrency: 2,
      onTaskDone: (id) => done.push(id),
    });
    expect(peak).toBeLessThanOrEqual(2);
    expect(Object.keys(result.replies).sort()).toEqual(tasks.map((t) => t.id).sort());
    expect(done.length).toBe(tasks.length);
  });
});

describe('runExtraTasks activity notes', () => {
  it('reports rejected replies, failed calls and saved parts', async () => {
    const sentences = Array.from({ length: 3 }, (_, i) => ({
      handle: i + 1,
      japanese: `文${i + 1}`,
      translation: `S${i + 1}`,
    }));
    const [task] = planExtraTasks(sentences, { structure: true });
    const replies = ['no structure lines here', 'S3 | 文3 | role | gloss'];
    const run = vi.fn(async () => {
      const next = replies.shift();
      return { reply: next!, backend: 'claude' };
    });
    const notes: string[] = [];
    const result = await runExtraTasks({
      tasks: [task!],
      sentences,
      replies: {},
      run,
      onTaskDone: () => {},
      onProgress: () => {},
      onNote: (text) => notes.push(text),
      isCancelled: () => false,
    });
    expect(result.failure).toBeNull();
    expect(notes[0]).toMatch(/reply rejected/);
    expect(notes[1]).toMatch(/received \(claude\)/);
  });
});
