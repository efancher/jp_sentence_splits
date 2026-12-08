import { describe, expect, it } from 'vitest';

import { createStageTimer, readLastTimings } from '../src/lib/stageTimer';

describe('stage timer', () => {
  it('persists after every mark so an interrupted import still leaves timings', () => {
    localStorage.clear();
    const timer = createStageTimer('test');
    timer.mark('clip');
    timer.mark('write sentences');
    expect(readLastTimings()).toMatch(/^clip \d+\.\ds · write sentences \d+\.\ds$/);
  });
});
