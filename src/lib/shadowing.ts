import {
  MAX_RECORDING_DURATION_MS,
  PlaybackCoordinator,
  RecordingService,
  ShadowReferencePlayer,
  type DualEarOptions,
  type RecordingMicMode,
  type TimeRangeMs,
} from './recording';

export type ShadowingStatus = 'idle' | 'requesting-mic' | 'recording' | 'stopped';

export interface ShadowReferenceOptions {
  blob: Blob;
  playbackRate?: number;
}

interface ShadowingSnapshot {
  status: ShadowingStatus;
  recordingElapsedMs: number;
  lastRecording: { blob: Blob; durationMs: number } | null;
  comparison: { mode: 'alternate' | 'dualEar'; attemptId: string } | null;
  error: string | null;
  /** True once the shadow-mode reference/analyser graph is actually up (not just requested). */
  shadowActive: boolean;
}

type Listener = () => void;

/** How long to ignore the playback position after seeking the reference. */
const SEEK_SETTLE_MS = 500;

const TICK_MS = 100;

function messageFor(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong.';
}

/**
 * Shared shadowing-practice controller: mic recording plus reference/attempt
 * comparison playback (docs/UNIFIED_APP_ARCHITECTURE.md §12, Phase 3).
 *
 * Deliberately a sibling to NativeAudioController, not a reuse of it — this
 * models materially different state (recording progress, comparison mode)
 * and coupling it to reference-only playback would risk regressing that
 * simpler, already-tested controller.
 */
export class ShadowingController {
  private listeners = new Set<Listener>();
  private snapshot: ShadowingSnapshot = {
    status: 'idle',
    recordingElapsedMs: 0,
    lastRecording: null,
    comparison: null,
    error: null,
    shadowActive: false,
  };
  private recordingService = new RecordingService();
  private playbackCoordinator = new PlaybackCoordinator();
  private shadowPlayer = new ShadowReferencePlayer();
  private timer: ReturnType<typeof setInterval> | undefined;
  private recordingStartedAt = 0;
  private stopping = false;
  private shadowLoop:
    | {
        onRep: (take: { blob: Blob; durationMs: number }) => void;
        clipSeconds: number;
        lastCurrentTime: number;
        cycling: boolean;
        /** Sub-range to loop within the clip; undefined loops the whole clip. */
        range?: TimeRangeMs;
        /** Silent pause between reps (ms). 0 = back-to-back. */
        gapMs: number;
        /** While set, the reference is muted and waiting for this wall-clock time before the next rep. */
        gapUntil?: number;
        /** Silent countdown (ms) recorded before the reference starts each rep. 0 = none. */
        leadInMs: number;
        /** While set, the reference is muted and waiting for this wall-clock time to start the rep. */
        leadInUntil?: number;
        /** After a seek the element can report its old position for a while (Safari on blobs); ignore range checks until then. */
        settleUntil?: number;
        /** Position the element reported just before the gap/lead-in seek; seeing it again inside the settle window means the seek hasn't landed. */
        settleStaleAt?: number;
        /** Wall-clock time of the last recorder cycle, so a stalled element can't count reps in a burst. */
        lastCycleAt: number;
      }
    | undefined;

  getSnapshot = (): ShadowingSnapshot => this.snapshot;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private notify(patch: Partial<ShadowingSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of this.listeners) listener();
  }

  async startRecording(
    micMode?: RecordingMicMode,
    shadowReference?: ShadowReferenceOptions,
    options?: { reuseStream?: boolean },
  ): Promise<void> {
    if (
      this.snapshot.status === 'recording' ||
      this.snapshot.status === 'requesting-mic'
    ) {
      return;
    }
    this.notify({
      status: 'requesting-mic',
      recordingElapsedMs: 0,
      lastRecording: null,
      error: null,
      shadowActive: false,
    });
    try {
      await this.recordingService.start({
        ...(micMode ? { micMode } : {}),
        ...(options?.reuseStream ? { reuseStream: true } : {}),
      });
    } catch (error) {
      this.notify({ status: 'idle', error: messageFor(error) });
      return;
    }
    this.recordingStartedAt = Date.now();
    this.notify({ status: 'recording', recordingElapsedMs: 0 });
    this.timer = setInterval(() => this.tick(), TICK_MS);

    if (micMode === 'shadow' && shadowReference) {
      const stream = this.recordingService.getStream();
      if (stream) {
        try {
          await this.shadowPlayer.start(
            stream,
            shadowReference.blob,
            shadowReference.playbackRate,
          );
          this.notify({ shadowActive: true });
        } catch (error) {
          // Non-fatal: the mic recording itself is unaffected, only the
          // play-along reference/live-waveform side failed to start.
          this.notify({ error: messageFor(error) });
        }
      }
    }
  }

  /**
   * Hands-free shadow-rep loop (guided-shadowing stages 3-4). Unlike
   * `startRecording('shadow')` run repeatedly, all the gesture-gated setup
   * — `getUserMedia`, `AudioContext.resume()`, the first reference
   * `play()` — happens **once**, under the caller's tap; after that the
   * reference `<audio loop>` re-plays itself and only `MediaRecorder`
   * cycling runs, so it survives on iOS Safari. Each time the reference
   * wraps we cycle the recorder so `onRep` gets one take per rep. The
   * shared mic analyser stays up, so the live waveform works. End with
   * `stopShadowLoop()`.
   *
   * `range` loops just a sub-span of the clip (from "Mark start"/"Mark
   * end"); `playbackRate` and `range` can both be changed live afterwards
   * via `updateShadowLoop` without tearing the graph down and re-running
   * the gesture-gated setup.
   */
  async startShadowLoop(
    blob: Blob,
    opts: {
      playbackRate?: number;
      range?: TimeRangeMs | null;
      /** Silent pause between reps, in ms. */
      gapMs?: number;
      /** Recorded lead-in before the reference starts each rep, in ms. */
      leadInMs?: number;
      onRep: (take: { blob: Blob; durationMs: number }) => void;
    },
  ): Promise<void> {
    if (this.snapshot.status === 'recording' || this.snapshot.status === 'requesting-mic') {
      return;
    }
    this.notify({
      status: 'requesting-mic',
      recordingElapsedMs: 0,
      lastRecording: null,
      error: null,
      shadowActive: false,
    });
    try {
      await this.recordingService.start({ micMode: 'shadow', reuseStream: true });
    } catch (error) {
      this.notify({ status: 'idle', error: messageFor(error) });
      return;
    }
    const stream = this.recordingService.getStream();
    if (!stream) {
      this.recordingService.cancel();
      this.notify({ status: 'idle', error: 'No microphone stream available.' });
      return;
    }
    try {
      await this.shadowPlayer.start(stream, blob, opts.playbackRate ?? 1, { loop: true });
    } catch (error) {
      this.recordingService.cancel();
      this.notify({ status: 'idle', error: messageFor(error), shadowActive: false });
      return;
    }
    const range = opts.range ?? undefined;
    if (range) this.shadowPlayer.seek(range.startMs / 1000);
    this.shadowLoop = {
      onRep: opts.onRep,
      clipSeconds: range
        ? Math.max(0.2, (range.endMs - range.startMs) / 1000)
        : this.shadowPlayer.duration() ?? 3,
      lastCurrentTime: this.shadowPlayer.currentTime(),
      cycling: false,
      range,
      gapMs: Math.max(0, opts.gapMs ?? 0),
      leadInMs: Math.max(0, opts.leadInMs ?? 0),
      lastCycleAt: 0,
    };
    if (this.shadowLoop.leadInMs > 0) {
      // First rep gets the same countdown: hold the reference silent until the lead-in is over.
      this.shadowPlayer.setMuted(true);
      this.shadowLoop.leadInUntil = Date.now() + this.shadowLoop.leadInMs;
    }
    this.recordingStartedAt = Date.now();
    this.notify({ status: 'recording', recordingElapsedMs: 0, shadowActive: true });
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  /**
   * Live tweak of an in-flight shadow loop — "Playback speed" and the
   * "Mark start"/"Mark end" target range stay adjustable while looping
   * instead of forcing a stop/restart. No-ops when no loop is running.
   */
  updateShadowLoop(opts: {
    playbackRate?: number;
    range?: TimeRangeMs | null;
    gapMs?: number;
    leadInMs?: number;
  }): void {
    const loop = this.shadowLoop;
    if (!loop) return;
    if (opts.leadInMs !== undefined) {
      loop.leadInMs = Math.max(0, opts.leadInMs);
      if (loop.leadInUntil !== undefined) loop.leadInUntil = Math.min(loop.leadInUntil, Date.now() + loop.leadInMs);
    }
    if (opts.gapMs !== undefined) {
      loop.gapMs = Math.max(0, opts.gapMs);
      // Shortening the pause takes effect on the one already running.
      if (loop.gapUntil !== undefined) loop.gapUntil = Math.min(loop.gapUntil, Date.now() + loop.gapMs);
    }
    if (opts.playbackRate !== undefined) {
      this.shadowPlayer.setPlaybackRate(opts.playbackRate);
    }
    if (opts.range !== undefined) {
      const range = opts.range ?? undefined;
      loop.range = range;
      if (range) {
        loop.clipSeconds = Math.max(0.2, (range.endMs - range.startMs) / 1000);
        const now = this.shadowPlayer.currentTime();
        if (now < range.startMs / 1000 || now >= range.endMs / 1000) {
          this.shadowPlayer.seek(range.startMs / 1000);
          loop.lastCurrentTime = range.startMs / 1000;
          loop.settleUntil = Date.now() + SEEK_SETTLE_MS;
        }
      } else {
        loop.clipSeconds = this.shadowPlayer.duration() ?? 3;
      }
    }
  }

  stopShadowLoop(): void {
    const loop = this.shadowLoop;
    this.shadowLoop = undefined;
    this.clearTimer();
    if (!loop) return;
    void this.recordingService
      .stop()
      .then((take) => {
        loop.onRep(take);
        this.notify({ status: 'stopped', lastRecording: take, error: null, shadowActive: false });
      })
      .catch(() => this.notify({ status: 'idle', shadowActive: false }))
      .finally(() => {
        this.recordingService.releaseStream();
        this.shadowPlayer.teardown();
      });
  }

  private tick(): void {
    if (this.shadowLoop) {
      this.tickShadowLoop(this.shadowLoop);
      return;
    }
    const elapsed = Date.now() - this.recordingStartedAt;
    if (elapsed >= MAX_RECORDING_DURATION_MS) {
      this.notify({ recordingElapsedMs: MAX_RECORDING_DURATION_MS });
      void this.stopRecording();
      return;
    }
    this.notify({ recordingElapsedMs: elapsed });
  }

  private tickShadowLoop(loop: NonNullable<ShadowingController['shadowLoop']>): void {
    const now = this.shadowPlayer.currentTime();
    if (loop.leadInUntil !== undefined) {
      if (Date.now() < loop.leadInUntil) return;
      // Countdown over: the reference has been playing muted, so rewind it to the rep start as it unmutes.
      loop.leadInUntil = undefined;
      const startSec = loop.range ? loop.range.startMs / 1000 : 0;
      this.seekForRepStart(loop, startSec);
      this.shadowPlayer.setMuted(false);
      return;
    }
    if (loop.gapUntil !== undefined) {
      if (Date.now() < loop.gapUntil) return;
      // Pause over: restart the rep. The reference kept playing (muted) rather than pausing,
      // because iOS Safari won't let a timer call play() again — only seek and unmute are allowed.
      loop.gapUntil = undefined;
      const startSec = loop.range ? loop.range.startMs / 1000 : 0;
      this.seekForRepStart(loop, startSec);
      if (loop.leadInMs > 0) {
        // The new take starts now, so it records the countdown too; the reference stays muted until it ends.
        loop.leadInUntil = Date.now() + loop.leadInMs;
      } else {
        this.shadowPlayer.setMuted(false);
      }
      this.cycleShadowLoopRecorder(loop);
      return;
    }
    if (loop.gapMs > 0 || loop.leadInMs > 0) {
      const startSec = loop.range ? loop.range.startMs / 1000 : 0;
      const endSec = loop.range ? loop.range.endMs / 1000 : (this.shadowPlayer.duration() ?? loop.clipSeconds);
      // Right after a seek the element can keep reporting its old (end-of-range) position; without
      // this guard that read looked like a finished rep, so the loop re-entered the pause and
      // skipped the audio entirely, several times over, until a seek landed in time.
      if (loop.settleUntil !== undefined) {
        const stale = loop.settleStaleAt !== undefined && Math.abs(now - loop.settleStaleAt) < 0.05;
        if (Date.now() < loop.settleUntil && (this.shadowPlayer.isSeeking() || stale)) return;
        loop.settleUntil = undefined;
        loop.settleStaleAt = undefined;
      }
      const wrapped = loop.lastCurrentTime - now > 0.5;
      if (now >= endSec - 0.02 || now < startSec - 0.05 || wrapped) {
        this.shadowPlayer.setMuted(true);
        this.seekForRepStart(loop, startSec);
        loop.gapUntil = Date.now() + loop.gapMs;
        return;
      }
      loop.lastCurrentTime = now;
      return;
    }
    // Sub-range loop: the native <audio loop> only wraps at the clip's real
    // end, so we watch the range boundary ourselves and seek back to start.
    // (`now < startSec` also catches a native wrap-to-0 when the range
    // doesn't start at 0.)
    if (loop.range) {
      // A seek hasn't landed yet (the element still reports the old position): re-seeking and
      // cycling on every tick made the rep count race with the reference silent and stuck.
      if (loop.settleUntil !== undefined) {
        if (Date.now() < loop.settleUntil || this.shadowPlayer.isSeeking()) return;
        loop.settleUntil = undefined;
      }
      const startSec = loop.range.startMs / 1000;
      const endSec = loop.range.endMs / 1000;
      if (now >= endSec || now < startSec - 0.05) {
        this.shadowPlayer.seek(startSec);
        loop.lastCurrentTime = startSec;
        loop.settleUntil = Date.now() + SEEK_SETTLE_MS;
        this.cycleShadowLoopRecorder(loop);
        return;
      }
      loop.lastCurrentTime = now;
      return;
    }
    // Whole-clip loop: the reference wrapped (loop=true restarts silently)
    // when playback position jumps back by more than half the clip. No
    // per-tick notify — nothing in loop mode shows elapsed time, and a 10 Hz
    // snapshot churn re-renders the panel + waveform enough to scroll on mobile.
    const wrapped = loop.lastCurrentTime - now > loop.clipSeconds / 2;
    loop.lastCurrentTime = now;
    if (wrapped) this.cycleShadowLoopRecorder(loop);
  }

  /** Seek the reference to a rep start and remember the pre-seek position so a stale read isn't mistaken for the rep ending. */
  private seekForRepStart(loop: NonNullable<ShadowingController['shadowLoop']>, startSec: number): void {
    loop.settleStaleAt = this.shadowPlayer.currentTime();
    this.shadowPlayer.seek(startSec);
    loop.lastCurrentTime = startSec;
    loop.settleUntil = Date.now() + SEEK_SETTLE_MS;
  }

  private cycleShadowLoopRecorder(
    loop: NonNullable<ShadowingController['shadowLoop']>,
  ): void {
    if (loop.cycling) return;
    // A real rep takes at least about the clip's length (speeds up to ~2x): closer wraps are a stalled element.
    if (Date.now() - loop.lastCycleAt < loop.clipSeconds * 250) return;
    loop.lastCycleAt = Date.now();
    loop.cycling = true;
    void this.recordingService
      .cycleRecorder()
      .then((take) => loop.onRep(take))
      .catch((error) => {
        // A rep that captured nothing (a quiet pass) is fine — keep going.
        // Anything else (mic track ended, recorder wedged) ends the loop
        // cleanly instead of spinning with the same error every wrap.
        if (error instanceof Error && error.message === 'No audio was captured.') {
          return;
        }
        this.endShadowLoop({ error: messageFor(error) });
      })
      .finally(() => {
        loop.cycling = false;
      });
  }

  private endShadowLoop(opts: { error?: string } = {}): void {
    if (!this.shadowLoop) return;
    this.shadowLoop = undefined;
    this.clearTimer();
    this.recordingService.cancel();
    this.shadowPlayer.teardown();
    this.notify({
      status: 'idle',
      recordingElapsedMs: 0,
      shadowActive: false,
      ...(opts.error ? { error: opts.error } : {}),
    });
  }

  async stopRecording(): Promise<{ blob: Blob; durationMs: number } | null> {
    if (this.snapshot.status !== 'recording' || this.stopping) return null;
    this.stopping = true;
    this.clearTimer();
    this.shadowPlayer.stop();
    try {
      const result = await this.recordingService.stop();
      this.notify({ status: 'stopped', lastRecording: result, error: null, shadowActive: false });
      return result;
    } catch (error) {
      this.notify({
        status: 'idle',
        lastRecording: null,
        error: messageFor(error),
        shadowActive: false,
      });
      return null;
    } finally {
      this.stopping = false;
    }
  }

  cancelRecording(): void {
    this.shadowLoop = undefined;
    this.clearTimer();
    this.recordingService.cancel();
    this.shadowPlayer.teardown();
    this.notify({
      status: 'idle',
      recordingElapsedMs: 0,
      lastRecording: null,
      error: null,
      shadowActive: false,
    });
  }

  /**
   * Close the mic stream and shadow play-along graph. `stopShadowLoop`
   * already does this; kept as an explicit safety-net for callers that
   * tear down out-of-band (panel unmount / stage change).
   */
  releaseRecordingStream(): void {
    this.shadowLoop = undefined;
    this.recordingService.releaseStream();
    this.shadowPlayer.teardown();
  }

  /** Shared analyser from the active shadow-mode session (do not open a second AudioContext). */
  getShadowAnalyser(): AnalyserNode | undefined {
    return this.shadowPlayer.getAnalyser();
  }

  /** True during the pause between reps of a hands-free shadow loop. */
  isShadowLoopInGap = (): boolean =>
    this.shadowLoop?.gapUntil !== undefined || this.shadowLoop?.leadInUntil !== undefined;

  /** Ms left in the recorded lead-in before the reference starts; 0 when not counting down. */
  getShadowLeadInRemainingMs = (): number => {
    const until = this.shadowLoop?.leadInUntil;
    return until === undefined ? 0 : Math.max(0, until - Date.now());
  };

  getShadowMediaTime(): number {
    return this.shadowPlayer.currentTime();
  }

  getShadowInputLabel(): string | undefined {
    return this.shadowPlayer.getInputLabel();
  }

  getShadowSampleRate(): number {
    return this.shadowPlayer.getSampleRate();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async playAlternate(
    referenceEl: HTMLAudioElement,
    attemptEl: HTMLAudioElement,
    attemptId: string,
    playbackRate = 1,
    referenceRange?: TimeRangeMs,
  ): Promise<void> {
    this.notify({ comparison: { mode: 'alternate', attemptId }, error: null });
    try {
      await this.playbackCoordinator.alternate(
        referenceEl,
        attemptEl,
        250,
        playbackRate,
        referenceRange,
      );
    } catch (error) {
      this.notify({ error: messageFor(error) });
    } finally {
      this.notify({ comparison: null });
    }
  }

  async playDualEar(
    referenceBlob: Blob,
    attemptBlob: Blob,
    attemptId: string,
    options?: DualEarOptions,
  ): Promise<void> {
    this.notify({ comparison: { mode: 'dualEar', attemptId }, error: null });
    try {
      await this.playbackCoordinator.dualEar(referenceBlob, attemptBlob, options);
    } catch (error) {
      this.notify({ error: messageFor(error) });
    } finally {
      this.notify({ comparison: null });
    }
  }

  stopComparison(): void {
    this.playbackCoordinator.cancel();
    this.notify({ comparison: null });
  }
}

export const shadowingController = new ShadowingController();
