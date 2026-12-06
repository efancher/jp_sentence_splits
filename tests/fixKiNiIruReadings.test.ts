import { describe, expect, it } from 'vitest';

import {
  fixKiNiIruInInlineReading,
  fixKiNiIruInReadingOnly,
} from '../src/lib/fixKiNiIruReadings';

describe('fixKiNiIruInInlineReading', () => {
  it('rewrites はい to い after 気[き]に入', () => {
    expect(fixKiNiIruInInlineReading('私[わたし]のお気[き]に入り[はいり]です')).toBe(
      '私[わたし]のお気[き]に入り[いり]です',
    );
    expect(fixKiNiIruInInlineReading('気[き]に入っ[はいっ]た')).toBe('気[き]に入っ[いっ]た');
  });
  it('leaves ordinary 入る alone and is idempotent', () => {
    const plain = '部屋[へや]に入り[はいり]ます';
    expect(fixKiNiIruInInlineReading(plain)).toBe(plain);
    const fixed = '気[き]に入り[いり]';
    expect(fixKiNiIruInInlineReading(fixed)).toBe(fixed);
  });
});

describe('fixKiNiIruInReadingOnly', () => {
  it('fixes きにはい', () => {
    expect(fixKiNiIruInReadingOnly('わたしのおきにはいりです')).toBe('わたしのおきにいりです');
  });
});
