/**
 * Looking up a free, known explanation for a grammar pattern: the vendored OpenJLPT text when the learner's pattern
 * resolves to curated entries (`grammarReference.ts`), plus search links to free sites for everything else. None of
 * this is graded or stored; it is reference material only.
 */
import { matchOwnPattern, normalizePatternKey, type OwnPattern, type ReferencePattern } from './grammarReference';

export interface ReferenceDetail {
  meaning?: string;
  notes?: string;
  examples?: { ja: string; en: string }[];
}

export interface ExplanationSense {
  /** The curated pattern label, e.g. 〜に（destination）. */
  pattern: string;
  level?: string;
  formation?: string;
  detail: ReferenceDetail;
}

/** Most senses shown for one pattern: a bare 〜に resolves to a dozen curated senses and would bury the page. */
export const MAX_EXPLANATION_SENSES = 3;

export function explanationSenses(
  own: OwnPattern,
  index: ReadonlyMap<string, ReferencePattern[]>,
  details: Readonly<Record<string, ReferenceDetail>>,
): { senses: ExplanationSense[]; truncated: boolean } {
  const entries = matchOwnPattern(own, index)?.entries ?? [];
  const senses: ExplanationSense[] = [];
  for (const entry of entries) {
    const detail = entry.id ? details[entry.id] : undefined;
    if (!detail || (!detail.meaning && !detail.notes && !detail.examples?.length)) continue;
    senses.push({ pattern: entry.pattern, level: entry.level, formation: entry.formation, detail });
  }
  return { senses: senses.slice(0, MAX_EXPLANATION_SENSES), truncated: senses.length > MAX_EXPLANATION_SENSES };
}

/** The text to search for: the first `/` variant without wave dashes or `(note)` parts. */
export function grammarSearchTerm(name: string): string {
  const first = name.split(/\s*[/・]\s*/)[0] ?? name;
  return normalizePatternKey(first) || name.trim();
}

export interface ExternalGrammarLink {
  label: string;
  url: string;
}

/** Search pages (not deep links: these sites have no stable per-pattern ids) of free grammar references. */
export function externalGrammarLinks(name: string): ExternalGrammarLink[] {
  const term = encodeURIComponent(grammarSearchTerm(name));
  return [
    { label: 'JLPT Sensei', url: `https://jlptsensei.com/?s=${term}` },
    { label: 'Imabi', url: `https://imabi.org/?s=${term}` },
    { label: 'Tae Kim', url: `https://guidetojapanese.org/learn/?s=${term}` },
  ];
}
