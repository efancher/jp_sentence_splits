import { describe, expect, it, vi } from 'vitest';

import {
  rowsForClipping,
  runAutopilot,
  type AutopilotApi,
  type AutopilotJob,
  type ClipBatchProgress,
} from '../src/lib/assistAutopilot';
import { emptyAssistRunState, type AssistRunSpec, type AssistRunState } from '../src/lib/assistRun';

const READY_JOB: AutopilotJob = {
  status: 'ready',
  transcript: [{ text: 'こんにちは', startMs: 0, endMs: 5000 }],
};
const REPLY = '[0:00] こんにちは。 || Hello.\n[0:02] 元気ですか。 || How are you?';
const SPEC: AssistRunSpec = {
  transcript: [],
  autopilot: true,
  options: {
    targets: false,
    constructions: false,
    walkthroughs: false,
    structure: false,
    comprehension: false,
    particles: false,
    grammar: false,
    production: false,
  },
};

function harness(overrides: Partial<AutopilotApi> = {}, assistDone = true) {
  const state = emptyAssistRunState();
  const saved: AssistRunState[] = [];
  const api: AutopilotApi = {
    getJob: vi.fn(async () => READY_JOB),
    startClipBatch: vi.fn(async (rows) => ({ status: 'running', total: rows.length, done: 0 }) as ClipBatchProgress),
    getClipBatch: vi.fn(async () => ({ status: 'done', total: 2, done: 2 }) as ClipBatchProgress),
    sleep: vi.fn(async () => undefined),
    ...overrides,
  };
  const runAssist = vi.fn(async () => {
    if (assistDone) {
      state.status = 'done';
      state.sentencesReply = REPLY;
    } else {
      state.status = 'failed';
      state.failure = 'assistant down';
    }
  });
  const run = runAutopilot({
    spec: SPEC,
    state,
    api,
    runAssist,
    save: (s) => saved.push(structuredClone(s)),
    isCancelled: () => false,
  });
  return { state, saved, api, runAssist, run };
}

describe('rowsForClipping', () => {
  it('parses the sentences reply into the rows the review page will clip', () => {
    const rows = rowsForClipping(REPLY, [{ text: 'x', startMs: 0, endMs: 9000, isAuto: false, lowConfidence: false }]);
    expect(rows.map((r) => [r.japanese, r.english, r.startMs, r.endMs])).toEqual([
      ['こんにちは。', 'Hello.', 0, 2000],
      ['元気ですか。', 'How are you?', 2000, 9000],
    ]);
  });
});

describe('runAutopilot', () => {
  it('waits for the job, runs the assistant, cuts clips and only then reports done', async () => {
    let polls = 0;
    const h = harness({
      getJob: vi.fn(async () => (++polls < 3 ? { status: 'transcript' } : READY_JOB)),
    });
    await h.run;
    expect(h.api.sleep).toHaveBeenCalled();
    expect(h.runAssist).toHaveBeenCalledTimes(1);
    expect(h.runAssist).toHaveBeenCalledWith(expect.objectContaining({ transcript: expect.any(Array) }));
    expect(h.state.status).toBe('done');
    expect(h.state.autopilot).toMatchObject({ stage: 'ready', done: 2, total: 2 });
    // never "done" before the clips exist
    const firstDone = h.saved.findIndex((s) => s.status === 'done');
    expect(h.saved[firstDone]!.autopilot?.stage).toBe('ready');
  });

  it('fails the run when the download fails', async () => {
    const h = harness({ getJob: vi.fn(async () => ({ status: 'error', error: 'bot blocked' })) });
    await expect(h.run).rejects.toThrow('bot blocked');
    expect(h.runAssist).not.toHaveBeenCalled();
  });

  it('leaves a failed assistant run alone and cuts nothing', async () => {
    const h = harness({}, false);
    await h.run;
    expect(h.state.status).toBe('failed');
    expect(h.api.startClipBatch).not.toHaveBeenCalled();
  });

  it('restarts a failed clip batch once, then falls back without failing the run', async () => {
    const failed: ClipBatchProgress = { status: 'failed', total: 2, done: 1, error: 'ffmpeg hiccup' };
    const h = harness({ startClipBatch: vi.fn(async () => failed) });
    await h.run;
    expect(h.api.startClipBatch).toHaveBeenCalledTimes(2);
    expect(h.state.status).toBe('done');
    expect(h.state.autopilot).toMatchObject({ stage: 'failed', error: 'ffmpeg hiccup' });
  });
});
