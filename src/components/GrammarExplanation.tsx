import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect, useState } from 'react';

import { getDb } from '../db/repository';

import {
  explanationSenses,
  externalGrammarLinks,
  type ExplanationSense,
  type ReferenceDetail,
} from '../lib/grammarExplanation';
import { buildReferenceIndex, type OwnPattern } from '../lib/grammarReference';

interface Loaded {
  senses: ExplanationSense[];
  truncated: boolean;
}

/**
 * "Known explanation" for a grammar pattern: the vendored OpenJLPT text when the pattern matches a curated entry
 * (lazy-loaded the first time it is opened), and search links to free grammar sites either way. Reference only:
 * opening it grades nothing and creates no card. The OpenJLPT data is CC BY-SA 4.0, hence the attribution line.
 */
export function GrammarExplanation({ pattern, defaultOpen = false }: { pattern: OwnPattern; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const [loaded, setLoaded] = useState<Loaded | 'loading' | 'failed' | undefined>();
  const [started, setStarted] = useState(false);
  // The pattern's own saved text (shortMeaning / explanation / notes), shown when no curated entry matches.
  const own = useLiveQuery(() => getDb().grammarPatterns.get(pattern.id), [pattern.id]);
  const ownText = [own?.shortMeaning, own?.explanation, own?.structuralNotes].filter(Boolean);

  function load() {
    if (started) return;
    setStarted(true);
    setLoaded('loading');
    void Promise.all([import('../data/openJlptGrammar.json'), import('../data/openJlptGrammarDetail.json')]).then(
      ([{ default: reference }, { default: detail }]) => {
        setLoaded(
          explanationSenses(
            pattern,
            buildReferenceIndex(reference.patterns),
            detail.entries as Record<string, ReferenceDetail>,
          ),
        );
      },
      () => setLoaded('failed'),
    );
  }
  useEffect(() => {
    if (defaultOpen) load();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load once per mount; `load` is guarded by `started`
  }, []);

  return (
    <details
      className="grammar-explanation"
      open={open}
      onToggle={(event) => {
        const next = (event.currentTarget as HTMLDetailsElement).open;
        setOpen(next);
        if (next) load();
      }}
    >
      <summary>Known explanation</summary>
      <div className="stack" style={{ gap: '0.35rem', marginTop: '0.3rem' }}>
        {loaded === 'loading' ? <span className="muted">Loading…</span> : null}
        {loaded === 'failed' ? <span className="muted">Couldn't load the built-in explanation.</span> : null}
        {typeof loaded === 'object' && loaded.senses.length === 0 ? (
          ownText.length > 0 ? (
            <div className="stack" style={{ gap: '0.1rem' }}>
              {own?.structuralTemplate ? <div className="muted jp">{own.structuralTemplate}</div> : null}
              {ownText.map((text) => (
                <div key={text}>{text}</div>
              ))}
              <span className="muted" style={{ fontSize: '0.75rem' }}>
                Your saved notes for this pattern (not in the built-in list).
              </span>
            </div>
          ) : (
            <span className="muted">No built-in explanation for this pattern; try the links below.</span>
          )
        ) : null}
        {typeof loaded === 'object'
          ? loaded.senses.map((sense) => (
              <div key={sense.pattern} className="stack" style={{ gap: '0.1rem' }}>
                <div>
                  <strong className="jp">{sense.pattern}</strong>
                  {sense.level ? <span className="muted"> · {sense.level}</span> : null}
                </div>
                {sense.detail.meaning ? <div>{sense.detail.meaning}</div> : null}
                {sense.formation ? <div className="muted">Formation: {sense.formation}</div> : null}
                {sense.detail.notes ? <div className="muted">{sense.detail.notes}</div> : null}
                {sense.detail.examples?.map((example) => (
                  <div key={example.ja}>
                    <span className="jp">{example.ja}</span> <span className="muted">{example.en}</span>
                  </div>
                ))}
              </div>
            ))
          : null}
        {typeof loaded === 'object' && loaded.truncated ? (
          <span className="muted">More senses exist; see the pattern's page or the links below.</span>
        ) : null}
        <div className="row" style={{ gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
          <span className="muted">Search:</span>
          {externalGrammarLinks(pattern.canonicalName).map((link) => (
            <a key={link.label} href={link.url} target="_blank" rel="noopener noreferrer">
              {link.label} ↗
            </a>
          ))}
        </div>
        {typeof loaded === 'object' && loaded.senses.length > 0 ? (
          <span className="muted" style={{ fontSize: '0.75rem' }}>
            Explanations from{' '}
            <a href="https://github.com/evanclan/OpenJLPT" target="_blank" rel="noopener noreferrer">
              OpenJLPT
            </a>{' '}
            (CC BY-SA 4.0).
          </span>
        ) : null}
      </div>
    </details>
  );
}
