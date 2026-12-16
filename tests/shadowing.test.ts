import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_RECORDING_DURATION_MS } from '../src/lib/recording';
import { ShadowingController } from '../src/lib/shadowing';

const FakeShadowReferencePlayer = vi.hoisted(() => {
  class FakeShadowReferencePlayer {
    static instances: FakeShadowReferencePlayer[] = [];
    fakeCurrentTime = 0;
    start = vi.fn(
      async (
        _stream: MediaStream,
        _blob: Blob,
        _playbackRate?: number,
        _options?: { loop?: boolean },
      ) => undefined,
    );
    stop = vi.fn();
    teardown = vi.fn();
    getAnalyser = vi.fn(() => undefined);
    currentTime = vi.fn(() => this.fakeCurrentTime);
    duration = vi.fn((): number | undefined => 2);
    getSampleRate = vi.fn(() => 48_000);
    setPlaybackRate = vi.fn();
    setMuted = vi.fn();
    isSeeking = vi.fn(() => false);
    seek = vi.fn((seconds: number) => {
      this.fakeCurrentTime = seconds;
    });

    constructor() {
      FakeShadowReferencePlayer.instances.push(this);
    }
  }
  return FakeShadowReferencePlayer;
});

vi.mock('../src/lib/recording', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/recording')>();
  return { ...actual, ShadowReferencePlayer: FakeShadowReferencePlayer };
});

class FakeMediaStreamTrack {
  readyState: 'live' | 'ended' = 'live';
  stop = vi.fn(() => {
    this.readyState = 'ended';
  });
}

class FakeMediaStream {
  private tracks = [new FakeMediaStreamTrack()];
  getTracks() {
    return this.tracks;
  }
}

type DataHandler = (event: { data: Blob }) => void;

class FakeMediaRecorder {
  static isTypeSupported() {
    return true;
  }

  state: 'inactive' | 'recording' = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: DataHandler | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public stream: FakeMediaStream) {}

  start() {
    this.state = 'recording';
  }

  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['chunk'], { type: this.mimeType }) });
    this.onstop?.();
  }
}

function stubMediaDevices(
  getUserMedia: () => Promise<FakeMediaStream> = async () => new FakeMediaStream(),
) {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn(getUserMedia) },
  });
}

class FakeAudioElement {
  listeners: Record<string, Array<() => void>> = {};
  currentTime = 0;
  playbackRate = 1;
  preservesPitch = false;
  play = vi.fn(async () => undefined);
  pause = vi.fn();

  addEventListener(type: string, handler: () => void) {
    (this.listeners[type] ??= []).push(handler);
  }

  removeEventListener(type: string, handler: () => void) {
    this.listeners[type] = (this.listeners[type] ?? []).filter(
      (existing) => existing !== handler,
    );
  }

  dispatch(type: string) {
    for (const handler of [...(this.listeners[type] ?? [])]) handler();
  }
}

describe('ShadowingController recording lifecycle', () => {
  beforeEach(() => {
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    stubMediaDevices();
  });

  afterEach(() => vi.unstubAllGlobals());

  it('transitions idle -> requesting-mic -> recording -> stopped', async () => {
    const controller = new ShadowingController();
    expect(controller.getSnapshot().status).toBe('idle');

    const startPromise = controller.startRecording();
    expect(controller.getSnapshot().status).toBe('requesting-mic');
    await startPromise;
    expect(controller.getSnapshot().status).toBe('recording');

    const result = await controller.stopRecording();
    expect(controller.getSnapshot().status).toBe('stopped');
    expect(controller.getSnapshot().lastRecording).toEqual(result);
    expect(result?.blob.size).toBeGreaterThan(0);
  });

  it('surfaces an error when mic access is denied', async () => {
    stubMediaDevices(async () => {
      throw new Error('Permission denied');
    });
    const controller = new ShadowingController();
    await controller.startRecording();
    expect(controller.getSnapshot()).toMatchObject({
      status: 'idle',
      error: 'Microphone access failed: Permission denied',
    });
  });

  it('cancelRecording resets to idle without producing a recording', async () => {
    const controller = new ShadowingController();
    await controller.startRecording();
    controller.cancelRecording();
    expect(controller.getSnapshot()).toMatchObject({
      status: 'idle',
      lastRecording: null,
      recordingElapsedMs: 0,
    });
  });

  it('ticks elapsed time and auto-stops at the max duration', async () => {
    vi.useFakeTimers();
    try {
      const controller = new ShadowingController();
      await controller.startRecording();
      expect(controller.getSnapshot().status).toBe('recording');

      await vi.advanceTimersByTimeAsync(MAX_RECORDING_DURATION_MS + 500);

      expect(controller.getSnapshot().status).toBe('stopped');
      expect(controller.getSnapshot().recordingElapsedMs).toBe(
        MAX_RECORDING_DURATION_MS,
      );
      expect(controller.getSnapshot().lastRecording?.blob.size).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ShadowingController shadow mode', () => {
  beforeEach(() => {
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    stubMediaDevices();
    FakeShadowReferencePlayer.instances = [];
  });

  afterEach(() => vi.unstubAllGlobals());

  it('starts the shadow reference player with the recording stream and marks shadowActive', async () => {
    const controller = new ShadowingController();
    const blob = new Blob(['ref'], { type: 'audio/webm' });
    await controller.startRecording('shadow', { blob, playbackRate: 0.75 });

    expect(controller.getSnapshot()).toMatchObject({ status: 'recording', shadowActive: true });
    const player = FakeShadowReferencePlayer.instances[0]!;
    expect(player.start).toHaveBeenCalledWith(expect.anything(), blob, 0.75);
  });

  it('does not start the shadow player without shadow micMode', async () => {
    const controller = new ShadowingController();
    const blob = new Blob(['ref'], { type: 'audio/webm' });
    await controller.startRecording(undefined, { blob });

    expect(controller.getSnapshot().shadowActive).toBe(false);
    expect(FakeShadowReferencePlayer.instances[0]?.start).not.toHaveBeenCalled();
  });

  it('stopRecording stops the shadow player and clears shadowActive', async () => {
    const controller = new ShadowingController();
    const blob = new Blob(['ref'], { type: 'audio/webm' });
    await controller.startRecording('shadow', { blob });
    expect(controller.getSnapshot().shadowActive).toBe(true);

    await controller.stopRecording();
    expect(controller.getSnapshot().shadowActive).toBe(false);
    expect(FakeShadowReferencePlayer.instances[0]?.stop).toHaveBeenCalledOnce();
  });

  it('cancelRecording tears the shadow player down and clears shadowActive', async () => {
    const controller = new ShadowingController();
    const blob = new Blob(['ref'], { type: 'audio/webm' });
    await controller.startRecording('shadow', { blob });

    controller.cancelRecording();
    expect(controller.getSnapshot().shadowActive).toBe(false);
    expect(FakeShadowReferencePlayer.instances[0]?.teardown).toHaveBeenCalledOnce();
  });

  it('surfaces a non-fatal error if the shadow player fails to start, recording continues', async () => {
    const controller = new ShadowingController();
    const blob = new Blob(['ref'], { type: 'audio/webm' });
    const player = FakeShadowReferencePlayer.instances[0]!;
    player.start = vi.fn(async () => {
      throw new Error('Reference audio failed to load.');
    });

    await controller.startRecording('shadow', { blob });
    expect(controller.getSnapshot()).toMatchObject({
      status: 'recording',
      shadowActive: false,
      error: 'Reference audio failed to load.',
    });
  });

  it('reuseStream keeps the mic open across reps; releaseRecordingStream closes it', async () => {
    let acquired: FakeMediaStream[] = [];
    stubMediaDevices(async () => {
      const stream = new FakeMediaStream();
      acquired.push(stream);
      return stream;
    });
    acquired = [];
    const controller = new ShadowingController();
    const blob = new Blob(['ref'], { type: 'audio/webm' });

    await controller.startRecording('shadow', { blob }, { reuseStream: true });
    await controller.stopRecording();
    // Second rep reuses the same stream — no new getUserMedia.
    await controller.startRecording('shadow', { blob }, { reuseStream: true });
    expect(acquired).toHaveLength(1);
    expect(acquired[0]!.getTracks()[0]!.stop).not.toHaveBeenCalled();

    await controller.stopRecording();
    controller.releaseRecordingStream();
    expect(acquired[0]!.getTracks()[0]!.stop).toHaveBeenCalledOnce();

    // A fresh rep after release acquires again.
    await controller.startRecording('shadow', { blob }, { reuseStream: true });
    expect(acquired).toHaveLength(2);
  });

  it('a non-reused shadow recording still closes the mic on stop', async () => {
    let acquired: FakeMediaStream[] = [];
    stubMediaDevices(async () => {
      const stream = new FakeMediaStream();
      acquired.push(stream);
      return stream;
    });
    acquired = [];
    const controller = new ShadowingController();
    await controller.startRecording('shadow', { blob: new Blob(['ref']) });
    await controller.stopRecording();
    expect(acquired[0]!.getTracks()[0]!.stop).toHaveBeenCalledOnce();
  });

  it('startShadowLoop loops the reference and cycles one take per wrap', async () => {
    const controller = new ShadowingController();
    const blob = new Blob(['ref'], { type: 'audio/webm' });
    const takes: Array<{ blob: Blob; durationMs: number }> = [];

    await controller.startShadowLoop(blob, {
      playbackRate: 1,
      onRep: (take) => takes.push(take),
    });
    expect(controller.getSnapshot()).toMatchObject({ status: 'recording', shadowActive: true });
    const player = FakeShadowReferencePlayer.instances.at(-1)!;
    expect(player.start).toHaveBeenCalledWith(expect.anything(), blob, 1, { loop: true });

    // Advance playback, then wrap it (currentTime jumps back past half the clip).
    player.fakeCurrentTime = 1.9;
    await new Promise((r) => setTimeout(r, 150));
    player.fakeCurrentTime = 0.1;
    await new Promise((r) => setTimeout(r, 250));
    expect(takes).toHaveLength(1);

    controller.stopShadowLoop();
    await new Promise((r) => setTimeout(r, 30));
    expect(takes).toHaveLength(2); // final take captured on stop
    expect(controller.getSnapshot()).toMatchObject({ status: 'stopped', shadowActive: false });
    expect(player.teardown).toHaveBeenCalled();
  });

  it('a range loop whose seek never lands counts one rep, not a burst', async () => {
    const controller = new ShadowingController();
    const blob = new Blob(['ref'], { type: 'audio/webm' });
    const takes: Array<{ blob: Blob; durationMs: number }> = [];

    await controller.startShadowLoop(blob, {
      range: { startMs: 8_870, endMs: 10_510 },
      onRep: (take) => takes.push(take),
    });
    const player = FakeShadowReferencePlayer.instances.at(-1)!;

    // Reaches the range end, then the element is stuck reporting a position before the range start.
    player.fakeCurrentTime = 10.6;
    await new Promise((r) => setTimeout(r, 150));
    player.fakeCurrentTime = 0;
    const seeksBefore = player.seek.mock.calls.length;
    await new Promise((r) => setTimeout(r, 400));

    expect(player.seek.mock.calls.length).toBe(seeksBefore);
    expect(takes.length).toBeLessThanOrEqual(1);
    controller.stopShadowLoop();
    await new Promise((r) => setTimeout(r, 30));
  });

  it('startShadowLoop with a range seeks to the range start and wraps at the range end', async () => {
    const controller = new ShadowingController();
    const blob = new Blob(['ref'], { type: 'audio/webm' });
    const takes: Array<{ blob: Blob; durationMs: number }> = [];

    await controller.startShadowLoop(blob, {
      range: { startMs: 500, endMs: 1_500 },
      onRep: (take) => takes.push(take),
    });
    const player = FakeShadowReferencePlayer.instances.at(-1)!;
    expect(player.seek).toHaveBeenCalledWith(0.5);

    // Play past the range end — the controller seeks back to the start and
    // cycles one take, without waiting for the clip's real end.
    player.fakeCurrentTime = 1.6;
    await new Promise((r) => setTimeout(r, 150));
    expect(player.seek).toHaveBeenLastCalledWith(0.5);
    await new Promise((r) => setTimeout(r, 200));
    expect(takes).toHaveLength(1);

    controller.stopShadowLoop();
    await new Promise((r) => setTimeout(r, 30));
  });

  it('updateShadowLoop changes speed and range on an in-flight loop', async () => {
    const controller = new ShadowingController();
    await controller.startShadowLoop(new Blob(['ref']), { onRep: () => {} });
    const player = FakeShadowReferencePlayer.instances.at(-1)!;

    // Speed applies immediately — the loop-mode reference isn't routed through
    // the AudioContext, so there's no time-stretcher to glitch.
    controller.updateShadowLoop({ playbackRate: 0.75 });
    expect(player.setPlaybackRate).toHaveBeenCalledWith(0.75);

    // A range change repositions immediately when we're outside it.
    player.fakeCurrentTime = 5;
    controller.updateShadowLoop({ range: { startMs: 200, endMs: 900 } });
    expect(player.seek).toHaveBeenLastCalledWith(0.2);

    controller.stopShadowLoop();
    await new Promise((r) => setTimeout(r, 30));
  });

  it('pauses silently between reps when a gap is set, then restarts the rep', async () => {
    const controller = new ShadowingController();
    const takes: Array<{ blob: Blob; durationMs: number }> = [];
    await controller.startShadowLoop(new Blob(['ref']), {
      range: { startMs: 500, endMs: 1_500 },
      gapMs: 400,
      onRep: (take) => takes.push(take),
    });
    const player = FakeShadowReferencePlayer.instances.at(-1)!;

    // Reaching the range end starts the pause: muted, parked at the start, no take yet.
    player.fakeCurrentTime = 1.6;
    await new Promise((r) => setTimeout(r, 150));
    expect(player.setMuted).toHaveBeenLastCalledWith(true);
    expect(takes).toHaveLength(0);

    // After the gap the rep restarts audibly and one take is cycled.
    await new Promise((r) => setTimeout(r, 500));
    expect(player.setMuted).toHaveBeenLastCalledWith(false);
    expect(player.seek).toHaveBeenLastCalledWith(0.5);
    expect(takes).toHaveLength(1);

    controller.stopShadowLoop();
    await new Promise((r) => setTimeout(r, 30));
  });

  it('records a silent lead-in before each rep and unmutes the reference when it ends', async () => {
    const controller = new ShadowingController();
    const takes: Array<{ blob: Blob; durationMs: number }> = [];
    await controller.startShadowLoop(new Blob(['ref']), {
      range: { startMs: 500, endMs: 1_500 },
      leadInMs: 400,
      onRep: (take) => takes.push(take),
    });
    const player = FakeShadowReferencePlayer.instances.at(-1)!;

    // First rep: reference held silent during the countdown.
    expect(player.setMuted).toHaveBeenLastCalledWith(true);
    expect(controller.getShadowLeadInRemainingMs()).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 550));
    expect(player.setMuted).toHaveBeenLastCalledWith(false);
    expect(player.seek).toHaveBeenLastCalledWith(0.5);
    expect(controller.getShadowLeadInRemainingMs()).toBe(0);

    // Range end: the next take starts with the countdown, reference stays muted until it ends.
    player.fakeCurrentTime = 1.6;
    await new Promise((r) => setTimeout(r, 250));
    expect(takes).toHaveLength(1);
    expect(player.setMuted).toHaveBeenLastCalledWith(true);
    expect(controller.isShadowLoopInGap()).toBe(true);

    controller.stopShadowLoop();
    await new Promise((r) => setTimeout(r, 30));
  });

  it('ignores a stale position right after the gap seek instead of re-entering the pause', async () => {
    const controller = new ShadowingController();
    const takes: Array<{ blob: Blob; durationMs: number }> = [];
    await controller.startShadowLoop(new Blob(['ref']), {
      range: { startMs: 500, endMs: 1_500 },
      gapMs: 300,
      onRep: (take) => takes.push(take),
    });
    const player = FakeShadowReferencePlayer.instances.at(-1)!;
    // Safari-style: seeks don't land; the element keeps reporting its old position.
    player.seek = vi.fn();
    player.fakeCurrentTime = 1.6;
    await new Promise((r) => setTimeout(r, 150));
    expect(controller.isShadowLoopInGap()).toBe(true);
    await new Promise((r) => setTimeout(r, 400));
    // Gap over and unmuted; the stale 1.6 must not start another pause.
    expect(player.setMuted).toHaveBeenLastCalledWith(false);
    expect(controller.isShadowLoopInGap()).toBe(false);
    const mutes = player.setMuted.mock.calls.filter(([m]) => m === true).length;
    await new Promise((r) => setTimeout(r, 250));
    expect(player.setMuted.mock.calls.filter(([m]) => m === true)).toHaveLength(mutes);

    controller.stopShadowLoop();
    await new Promise((r) => setTimeout(r, 30));
  });

  it('shortening the gap live cuts the running pause short', async () => {
    const controller = new ShadowingController();
    await controller.startShadowLoop(new Blob(['ref']), {
      range: { startMs: 0, endMs: 1_000 },
      gapMs: 5_000,
      onRep: () => {},
    });
    const player = FakeShadowReferencePlayer.instances.at(-1)!;
    player.fakeCurrentTime = 1.1;
    await new Promise((r) => setTimeout(r, 150));
    expect(player.setMuted).toHaveBeenLastCalledWith(true);
    controller.updateShadowLoop({ gapMs: 0 });
    await new Promise((r) => setTimeout(r, 200));
    expect(player.setMuted).toHaveBeenLastCalledWith(false);

    controller.stopShadowLoop();
    await new Promise((r) => setTimeout(r, 30));
  });

  it('startShadowLoop surfaces a fatal error if the reference graph fails', async () => {
    const controller = new ShadowingController();
    const player = FakeShadowReferencePlayer.instances.at(-1)!;
    player.start = vi.fn(async () => {
      throw new Error('Audio context resume failed: NotAllowedError');
    });
    await controller.startShadowLoop(new Blob(['ref']), { onRep: () => {} });
    expect(controller.getSnapshot()).toMatchObject({
      status: 'idle',
      error: 'Audio context resume failed: NotAllowedError',
    });
  });

  it('exposes the shadow player analyser, media time, and sample rate', () => {
    const controller = new ShadowingController();
    const player = FakeShadowReferencePlayer.instances[0];
    expect(controller.getShadowAnalyser()).toBe(player?.getAnalyser());
    expect(controller.getShadowMediaTime()).toBe(0);
    expect(controller.getShadowSampleRate()).toBe(48_000);
  });
});

describe('ShadowingController comparison playback', () => {
  it('sets comparison state during alternate playback and clears it after', async () => {
    const controller = new ShadowingController();
    const reference = new FakeAudioElement();
    const learner = new FakeAudioElement();

    const done = controller.playAlternate(
      reference as unknown as HTMLAudioElement,
      learner as unknown as HTMLAudioElement,
      'attempt-1',
    );
    expect(controller.getSnapshot().comparison).toEqual({
      mode: 'alternate',
      attemptId: 'attempt-1',
    });

    reference.dispatch('ended');
    // playAlternate's default inter-clip gap is 250ms; wait past it so the
    // learner's `ended` listener is actually attached before we dispatch.
    await new Promise((resolve) => setTimeout(resolve, 300));
    learner.dispatch('ended');
    await done;

    expect(controller.getSnapshot().comparison).toBeNull();
  });

  it('passes a custom playbackRate through to both elements', async () => {
    const controller = new ShadowingController();
    const reference = new FakeAudioElement();
    const learner = new FakeAudioElement();

    const done = controller.playAlternate(
      reference as unknown as HTMLAudioElement,
      learner as unknown as HTMLAudioElement,
      'attempt-1',
      0.5,
    );
    expect(reference.playbackRate).toBe(0.5);
    expect(learner.playbackRate).toBe(0.5);

    reference.dispatch('ended');
    await new Promise((resolve) => setTimeout(resolve, 300));
    learner.dispatch('ended');
    await done;
  });

  it('stopComparison cancels an in-flight comparison', async () => {
    const controller = new ShadowingController();
    const reference = new FakeAudioElement();
    const learner = new FakeAudioElement();

    const done = controller.playAlternate(
      reference as unknown as HTMLAudioElement,
      learner as unknown as HTMLAudioElement,
      'attempt-1',
    );
    controller.stopComparison();
    await done;

    expect(controller.getSnapshot().comparison).toBeNull();
    expect(learner.play).not.toHaveBeenCalled();
  });
});
