import data from '../data/wordAlternatives.json';

/**
 * Close alternatives for interjections, adverbs and discourse particles. The data is an AI-drafted,
 * bundled asset (`src/data/wordAlternatives.json`): display only, never synced, graded or used to
 * decide eligibility. A word can sit in several groups (e.g. あの is a filler and an attention-getter).
 */
export interface AlternativeMember {
  /** Expressions/surfaces that match a tapped word. The first is shown. */
  forms: string[];
  note: string;
}

export interface AlternativeGroup {
  id: string;
  label: string;
  contrast: string;
  members: AlternativeMember[];
}

export interface WordAlternatives {
  groupId: string;
  label: string;
  contrast: string;
  /** The tapped word's own member, so the UI can highlight it. */
  current: AlternativeMember;
  /** The other members of the group, in the group's order. */
  others: AlternativeMember[];
}

const GROUPS = (data as { groups: AlternativeGroup[] }).groups;

/** Fold so ｴｯﾄ / ええと-style width and prolonged-mark variants still compare equal. */
function fold(text: string): string {
  return text.normalize('NFKC').trim();
}

const GROUPS_BY_FORM: Map<string, Array<{ group: AlternativeGroup; member: AlternativeMember }>> = (() => {
  const map = new Map<string, Array<{ group: AlternativeGroup; member: AlternativeMember }>>();
  for (const group of GROUPS) {
    for (const member of group.members) {
      for (const form of member.forms) {
        const key = fold(form);
        const list = map.get(key) ?? [];
        if (!list.some((entry) => entry.group === group)) list.push({ group, member });
        map.set(key, list);
      }
    }
  }
  return map;
})();

/**
 * Alternatives for a tapped word, or an empty list when it is in no group. Matches on the word's
 * expression and surface only (never the reading: a kana reading would also match unrelated
 * homophones). At most `limit` groups are returned, in file order.
 */
export function lookupWordAlternatives(
  word: { expression: string; surface: string },
  limit = 2,
): WordAlternatives[] {
  const keys = [fold(word.expression), fold(word.surface)].filter(Boolean);
  const seen = new Set<string>();
  const found: WordAlternatives[] = [];
  for (const key of keys) {
    for (const { group, member } of GROUPS_BY_FORM.get(key) ?? []) {
      if (seen.has(group.id)) continue;
      seen.add(group.id);
      found.push({
        groupId: group.id,
        label: group.label,
        contrast: group.contrast,
        current: member,
        others: group.members.filter((other) => other !== member),
      });
    }
  }
  return found.slice(0, limit);
}

/** Exposed for tests: the raw groups. */
export function allAlternativeGroups(): readonly AlternativeGroup[] {
  return GROUPS;
}
