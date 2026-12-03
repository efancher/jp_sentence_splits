/**
 * Refreshes src/data/openJlptGrammarDetail.json: the per-pattern explanation text (meaning, notes, two examples)
 * from OpenJLPT's grammar JSON (CC BY-SA 4.0), keyed by the same ids as src/data/openJlptGrammar.json.
 * The app shows it on grammar pages, the sentence walkthrough and the reader's Grammar check, and lazy-loads it.
 *
 *   npm run fetch:grammar-reference-detail
 */
import { writeFileSync } from 'node:fs';

const BASE = 'https://raw.githubusercontent.com/evanclan/OpenJLPT/main/data/json/grammar';
const LEVELS = ['n5', 'n4', 'n3', 'n2', 'n1'];
const MAX_EXAMPLES = 2;

interface RawEntry {
  id?: string;
  meaning?: string;
  notes?: string;
  examples?: { ja?: string; en?: string }[];
}

const entries: Record<string, { meaning?: string; notes?: string; examples?: { ja: string; en: string }[] }> = {};
for (const level of LEVELS) {
  const response = await fetch(`${BASE}/${level}.json`);
  if (!response.ok) throw new Error(`${level}: HTTP ${response.status}`);
  for (const raw of (await response.json()) as RawEntry[]) {
    if (!raw.id) continue;
    const examples = (raw.examples ?? [])
      .filter((example) => example.ja && example.en)
      .slice(0, MAX_EXAMPLES)
      .map((example) => ({ ja: example.ja!, en: example.en! }));
    entries[raw.id] = {
      ...(raw.meaning ? { meaning: raw.meaning } : {}),
      ...(raw.notes ? { notes: raw.notes } : {}),
      ...(examples.length > 0 ? { examples } : {}),
    };
  }
}

const out = {
  source: 'https://github.com/evanclan/OpenJLPT',
  license: 'CC BY-SA 4.0 (https://creativecommons.org/licenses/by-sa/4.0/)',
  attribution: 'Grammar explanations and examples from OpenJLPT by evanclan, trimmed to meaning/notes/two examples.',
  generatedAt: new Date().toISOString().slice(0, 10),
  entries,
};
writeFileSync(new URL('../src/data/openJlptGrammarDetail.json', import.meta.url), `${JSON.stringify(out, null, 1)}\n`);
console.log(`Wrote ${Object.keys(entries).length} entries`);
