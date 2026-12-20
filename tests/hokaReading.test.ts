import { describe, expect, it } from 'vitest';
import { inlineToKana, planHokaFix } from '../scripts/lib/hokaReading';

const base = { vocabulary_suggestions: null, target_vocabulary: null };

describe('planHokaFix', () => {
  it('fixes inline, reading_only and the suggestion for 他の', () => {
    const plan = planHokaFix({
      id: 's1',
      japanese: '東京で例えば魚を買うと、いつも他の場所から来ますね。',
      inline_reading: '東京[とうきょう]で例えば[たとえば]魚[さかな]を買う[かう]と、いつも他[た]の場所[ばしょ]から来[き]ますね。',
      reading_only: 'とうきょうでたとえばさかなをかうと、いつもたのばしょからきますね。',
      vocabulary_suggestions: [{ expression: '他', surface: '他', reading: 'た' }],
      target_vocabulary: null,
    });
    expect(plan?.patch.inline_reading).toContain('他[ほか]の場所');
    expect(plan?.patch.reading_only).toBe('とうきょうでたとえばさかなをかうと、いつもほかのばしょからきますね。');
    expect(plan?.patch.vocabulary_suggestions?.[0].reading).toBe('ほか');
  });

  it('patches reading_only by unique context when earlier readings disagree', () => {
    const plan = planHokaFix({
      id: 's2',
      japanese: '7月、8月が北海道の夏で、他の日本の地域の夏より少し短いです。',
      inline_reading: '7月[しちがつ]、8月[はちがつ]が北海道[ほっかいどう]の夏[なつ]で、他[た]の日本[にほん]の地域[ちいき]の夏[なつ]より少し[すこし]短い[みじかい]です。',
      reading_only: 'ななつき、はちがつがほっかいどうのなつで、たのにほんのちいきのなつよりすこしみじかいです。',
      ...base,
    });
    expect(plan?.patch.reading_only).toContain('で、ほかのにほん');
  });

  it('leaves compounds and non-他 rows alone', () => {
    expect(
      planHokaFix({ id: 's3', japanese: '他人です。', inline_reading: '他人[たにん]です。', reading_only: 'たにんです。', ...base }),
    ).toBeNull();
  });

  it('inlineToKana keeps kana and swaps ruby text', () => {
    expect(inlineToKana('他[た]の日本[にほん]')).toBe('たのにほん');
  });
});
