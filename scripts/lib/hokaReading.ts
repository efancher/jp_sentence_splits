/**
 * Planning logic for `fix-hoka-readings.ts`: the standalone word 他 ("other",
 * 他の/他に/他にも…) is ほか, but UniDic's first pick for the surface is た, so
 * mined sentences carry 他[た] in `inline_reading`, a た in `reading_only`
 * and a た reading on the 他 suggestion. Pure functions, no database access.
 */

export interface HokaVocabEntry {
  expression?: string;
  surface?: string;
  reading?: string;
  [key: string]: unknown;
}

export interface HokaSentence {
  id: string;
  japanese: string;
  inline_reading: string | null;
  reading_only: string | null;
  vocabulary_suggestions: HokaVocabEntry[] | null;
  target_vocabulary: HokaVocabEntry[] | null;
}

export interface HokaPatch {
  patch: Partial<Pick<HokaSentence, 'inline_reading' | 'reading_only' | 'vocabulary_suggestions' | 'target_vocabulary'>>;
  notes: string[];
}

const INLINE_OLD = '他[た]';
const INLINE_NEW = '他[ほか]';

/** The 他 is the standalone word only when the next character is a particle/punctuation, never a compound (他人, 他国). */
const STANDALONE_FOLLOWERS = /^(の|に|は|も|が|を|で|と|、|。|$)/;

/** Ruby `X[r]` (X = kanji/digit run plus okurigana) → `r`, every other character kept; enough to line up with `reading_only`. */
export function inlineToKana(inline: string): string {
  return inline.replace(/[\u4e00-\u9fff々0-9０-９]+[\u3040-\u309f]*\[([^\]]+)\]/g, (_m, reading: string) => reading);
}

function fixList(list: HokaVocabEntry[] | null): { next: HokaVocabEntry[] | null; changed: number } {
  if (!list) return { next: list, changed: 0 };
  let changed = 0;
  const next = list.map((entry) => {
    const isHoka = entry.expression === '他' || entry.surface === '他';
    if (isHoka && entry.reading === 'た') {
      changed += 1;
      return { ...entry, reading: 'ほか' };
    }
    return entry;
  });
  return { next: changed ? next : list, changed };
}

/** Patch only standalone 他 occurrences. `skipped` notes explain anything left alone. */
export function planHokaFix(row: HokaSentence): HokaPatch | null {
  const notes: string[] = [];
  const patch: HokaPatch['patch'] = {};

  const inline = row.inline_reading ?? '';
  let newInline = inline;
  let readingOnly = row.reading_only ?? '';
  let cursor = 0;
  for (;;) {
    const at = newInline.indexOf(INLINE_OLD, cursor);
    if (at < 0) break;
    cursor = at + INLINE_OLD.length;
    // 他[た] is the whole token only when preceded by a non-kanji (ruby groups are kanji-run+[reading]).
    const after = newInline.slice(at + INLINE_OLD.length);
    if (!STANDALONE_FOLLOWERS.test(after)) {
      notes.push(`left 他[た] before "${after.slice(0, 3)}" (not a particle)`);
      continue;
    }
    // reading_only is plain kana: patch by position, locating the 他 via the kana before + after it.
    const before = inlineToKana(newInline.slice(0, at));
    const tail = inlineToKana(after).slice(0, 4);
    if (readingOnly.startsWith(`${before}た${tail}`)) {
      readingOnly = `${before}ほか${readingOnly.slice(before.length + 1)}`;
    } else {
      const needle = `た${tail}`;
      const first = readingOnly.indexOf(needle);
      if (first >= 0 && first === readingOnly.lastIndexOf(needle) && tail.length >= 2) {
        readingOnly = `${readingOnly.slice(0, first)}ほか${readingOnly.slice(first + 1)}`;
      } else {
        notes.push('reading_only could not be located unambiguously; left unchanged');
      }
    }
    newInline = `${newInline.slice(0, at)}${INLINE_NEW}${after}`;
    cursor = at + INLINE_NEW.length;
  }
  if (newInline !== inline) patch.inline_reading = newInline;
  if (readingOnly !== (row.reading_only ?? '')) patch.reading_only = readingOnly;

  // Suggestions carry the same wrong reading; fix them only when the sentence has a standalone 他.
  const standalone = newInline !== inline || /他(?=[のにはもがをでと、。]|$)/.test(row.japanese);
  if (standalone) {
    const sug = fixList(row.vocabulary_suggestions);
    const tgt = fixList(row.target_vocabulary);
    if (sug.changed) patch.vocabulary_suggestions = sug.next;
    if (tgt.changed) patch.target_vocabulary = tgt.next;
  }
  return Object.keys(patch).length === 0 && notes.length === 0 ? null : { patch, notes };
}
