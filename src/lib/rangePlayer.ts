import { encodeWav } from './opusRange';

/**
 * Plays one range of a decoded `AudioBuffer` — for auditioning short slices
 * around a boundary, where the `<audio>` loop players' ~4 Hz `timeupdate` is
 * far too coarse to stop on a 300 ms edge. The slice is encoded to a WAV blob
 * and played through an `<audio>` element rather than Web Audio: on iOS, Web
 * Audio is muted by the ringer switch and can sit suspended/interrupted after
 * other audio, so the editor stayed silent while normal playback worked.
 * `play` calls `audio.play()` synchronously (no await first) so it stays inside
 * the tap gesture iOS requires. Slowed playback lowers pitch only where the
 * browser doesn't preserve it; fine for hearing where a word starts.
 */
export class RangePlayer {
  private audio: HTMLAudioElement | null = null;
  private url: string | null = null;

  async play(
    buffer: AudioBuffer,
    range: { startMs: number; endMs: number },
    options: { rate?: number; onEnded?: () => void } = {},
  ): Promise<void> {
    this.stop();
    const data = buffer.getChannelData(0);
    const a = Math.max(0, Math.floor((range.startMs / 1000) * buffer.sampleRate));
    const b = Math.min(data.length, Math.ceil((range.endMs / 1000) * buffer.sampleRate));
    if (b <= a) {
      options.onEnded?.();
      return;
    }
    const url = URL.createObjectURL(encodeWav(data.subarray(a, b), buffer.sampleRate));
    const audio = new Audio(url);
    audio.preload = 'auto';
    audio.playbackRate = options.rate ?? 1;
    audio.onended = () => {
      if (this.audio === audio) {
        this.release();
        options.onEnded?.();
      }
    };
    this.audio = audio;
    this.url = url;
    try {
      await audio.play();
    } catch {
      if (this.audio === audio) {
        this.release();
        options.onEnded?.();
      }
    }
  }

  private release(): void {
    const { audio, url } = this;
    this.audio = null;
    this.url = null;
    if (audio) {
      audio.onended = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    if (url) URL.revokeObjectURL(url);
  }

  stop(): void {
    this.release();
  }

  /** Stops playback and frees the slice. */
  dispose(): void {
    this.release();
  }
}
