import { describe, expect, it } from 'vitest';

import { isStaleIdbConnectionError, withDbReopenOnStale } from '../src/db/database';

describe('stale IndexedDB recovery', () => {
  it('recognises the iOS background error', () => {
    const error = new Error('Attempt to get records from database without an in-progress transaction');
    error.name = 'UnknownError';
    expect(isStaleIdbConnectionError(error)).toBe(true);
    expect(isStaleIdbConnectionError(new Error('boom'))).toBe(false);
  });

  it('retries once after reopening, and rethrows other errors', async () => {
    let calls = 0;
    const stale = Object.assign(new Error('without an in-progress transaction'), { name: 'UnknownError' });
    const result = await withDbReopenOnStale(async () => {
      calls += 1;
      if (calls === 1) throw stale;
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(calls).toBe(2);
    await expect(withDbReopenOnStale(async () => Promise.reject(new Error('other')))).rejects.toThrow('other');
  });
});
