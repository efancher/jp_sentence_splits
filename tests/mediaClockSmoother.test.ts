import { describe, expect, it } from 'vitest';

import { MediaClockSmoother, defaultOutputLatencySeconds, reportedOutputLatencySeconds } from '../src/lib/waveform';

describe('MediaClockSmoother', () => {
  it('turns a staircase clock into a steady ramp and snaps through a wrap', () => {
    const clock = new MediaClockSmoother();
    // The element only reports every 100 ms while frames arrive every ~16 ms.
    const out: number[] = [];
    for (let frame = 0; frame < 30; frame += 1) {
      out.push(clock.update(Math.floor((frame * 16) / 100) * 0.1, frame * 16));
    }
    // Never stalls or runs backwards, and never jumps by the raw 100 ms step.
    for (let i = 1; i < out.length; i += 1) {
      expect(out[i]! - out[i - 1]!).toBeGreaterThan(0);
      expect(out[i]! - out[i - 1]!).toBeLessThan(0.03);
    }
    expect(clock.update(0, 600)).toBe(0);
  });

  it('defaults to wired-sized delay unless the mic looks Bluetooth', () => {
    expect(defaultOutputLatencySeconds('FIFINE Microphone')).toBe(0.05);
    expect(defaultOutputLatencySeconds("Ed's AirPods Pro")).toBe(0.18);
    expect(defaultOutputLatencySeconds(undefined)).toBe(0.18);
  });

  it('reports output latency only when the browser gives a sane value', () => {
    expect(reportedOutputLatencySeconds({ outputLatency: 0.2, baseLatency: 0.01 })).toBeCloseTo(0.21);
    expect(reportedOutputLatencySeconds({})).toBeNull();
    expect(reportedOutputLatencySeconds({ outputLatency: 3 })).toBeNull();
  });
});
