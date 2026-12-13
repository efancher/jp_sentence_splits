import { useLiveQuery } from 'dexie-react-hooks';
import { useState } from 'react';
import { Link } from 'react-router-dom';

import {
  getDb,
  listCardIssueReportsWithContext,
  listChunkIssueReports,
  listSyncIssueReports,
  resolveCardIssueReport,
  resolveSyncIssueReport,
  settleChunkIssueReports,
} from '../db/repository';
import { NativeAudioButton } from '../components/NativeAudioButton';
import { ReadingFlagsPanel } from '../components/ReadingFlagsPanel';
import type { ChunkIssueReport } from '../domain/types';
import { chunkIssueKey } from '../lib/chunkIssues';
import { parseReadingFlagNote } from '../lib/readingFlagFix';

/**
 * Lists issues reported from in-app "Report issue"/"Report sync issue"
 * buttons (ReviewPage cards, and ConflictPanel/Account & sync settings for
 * sync trouble) — meant for batch triage, not immediate action: reports
 * pile up here (and sync to Supabase, queryable via
 * scripts/list-card-issues.ts / scripts/list-sync-issues.ts for a future
 * Claude session) until reviewed in one sitting.
 */
/**
 * Diagnostic snapshots run to hundreds of KB (page text, step timings, logs). A closed `<details>` still
 * puts its text in the DOM, and a few open reports made this page take 72 s+ to load on an iPhone, so
 * the text is only rendered once the section is opened.
 */
function DiagnosticsDetails({ label, text }: { label: string; text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="muted">{label}</summary>
      {open ? <pre className="conflict-pre">{text}</pre> : null}
    </details>
  );
}

interface ChunkIssueGroup {
  key: string;
  status: ChunkIssueReport['status'];
  source: ChunkIssueReport['source'];
  note: string;
  reports: ChunkIssueReport[];
  examples: { japanese: string; chunks: string[]; bookId?: string; sentenceId: string }[];
}

/** Open furigana flags are judged by ear per sentence (ReadingChecksSection), never as a pattern group. */
function isOpenReadingFlag(report: ChunkIssueReport): boolean {
  return report.status === 'open' && report.source === 'meaning_checks' && parseReadingFlagNote(report.note) !== null;
}

async function loadReadingCheckSentences(all: ChunkIssueReport[]) {
  const db = getDb();
  const reports = all.filter(isOpenReadingFlag);
  const sentenceIds = [...new Set(reports.map((report) => report.sentenceId))];
  const out = [];
  for (const sentenceId of sentenceIds) {
    const sentence = await db.sentences.get(sentenceId);
    if (!sentence) continue;
    const audio = await db.sentenceAudio.where('sentenceId').equals(sentenceId).first();
    out.push({ sentence, audio });
  }
  return out;
}

function ReadingChecksSection({ reports }: { reports: ChunkIssueReport[] }) {
  const items = useLiveQuery(() => loadReadingCheckSentences(reports), [reports]);
  if (!items || items.length === 0) return null;
  return (
    <section className="panel stack">
      <h2 style={{ margin: 0 }}>Reading checks ({items.length})</h2>
      <p className="muted" style={{ margin: 0 }}>
        The furigana and the assistant disagree. Play the sentence, then keep the furigana or use the
        assistant&rsquo;s reading. &ldquo;Keep&rdquo; also stops the same word being flagged on later imports.
      </p>
      {items.map(({ sentence, audio }) => (
        <div key={sentence.id} className="list-card stack">
          {audio ? (
            <NativeAudioButton audio={audio} hideAdjust />
          ) : (
            <span className="muted">No native audio for this sentence.</span>
          )}
          <ReadingFlagsPanel sentence={sentence} />
        </div>
      ))}
    </section>
  );
}

async function loadAudioAlignmentReports(all: ChunkIssueReport[]) {
  const db = getDb();
  const reports = all.filter(
    (report) => report.source === 'audio_alignment' && report.status === 'open',
  );
  const out = [];
  for (const report of reports) {
    const sentence = await db.sentences.get(report.sentenceId);
    const audio = await db.sentenceAudio.where('sentenceId').equals(report.sentenceId).first();
    const membership = await db.bookSentences.where('sentenceId').equals(report.sentenceId).first();
    out.push({ report, sentence, audio, bookId: membership?.bookId });
  }
  return out;
}

function AudioAlignmentSection({ reports }: { reports: ChunkIssueReport[] }) {
  const items = useLiveQuery(() => loadAudioAlignmentReports(reports), [reports]);
  if (!items || items.length === 0) return null;
  return (
    <section className="panel stack">
      <h2 style={{ margin: 0 }}>Misaligned audio ({items.length})</h2>
      <p className="muted" style={{ margin: 0 }}>
        Clips you flagged as not matching their text. Play, use Adjust to fix the edges (or re-cut from
        source), then mark resolved. &ldquo;Not an issue&rdquo; dismisses the flag.
      </p>
      {items.map(({ report, sentence, audio, bookId }) => (
        <div key={report.id} className="list-card stack">
          <p lang="ja" style={{ margin: 0 }}>{sentence?.japanese ?? '(sentence not found)'}</p>
          {audio ? <NativeAudioButton audio={audio} hideReport /> : <span className="muted">No native audio for this sentence.</span>}
          <div className="row">
            {bookId ? <Link to={`/books/${bookId}/analyze/${report.sentenceId}`}>Open in Analyze</Link> : null}
            <button type="button" onClick={() => void settleChunkIssueReports([report.id], 'dismissed')}>Not an issue</button>
            <button type="button" onClick={() => void settleChunkIssueReports([report.id], 'resolved')}>Mark resolved</button>
          </div>
        </div>
      ))}
    </section>
  );
}

async function loadChunkIssueGroups(all: ChunkIssueReport[]): Promise<ChunkIssueGroup[]> {
  const reports = all.filter(
    (report) => !isOpenReadingFlag(report) && report.source !== 'audio_alignment',
  );
  const groups = new Map<string, ChunkIssueGroup>();
  for (const report of reports) {
    const key = `${report.status}::${chunkIssueKey(report)}`;
    const group = groups.get(key) ?? {
      key,
      status: report.status,
      source: report.source,
      note: report.note,
      reports: [],
      examples: [],
    };
    group.reports.push(report);
    groups.set(key, group);
  }
  const db = getDb();
  for (const group of groups.values()) {
    for (const report of group.reports.slice(0, 3)) {
      const sentence = await db.sentences.get(report.sentenceId);
      const membership = await db.bookSentences.where('sentenceId').equals(report.sentenceId).first();
      group.examples.push({
        japanese: sentence?.japanese ?? '(sentence not found)',
        chunks: report.chunks,
        bookId: membership?.bookId,
        sentenceId: report.sentenceId,
      });
    }
  }
  return [...groups.values()].sort((a, b) => b.reports.length - a.reports.length);
}

function ChunkIssuesSection({ reports }: { reports: ChunkIssueReport[] }) {
  const [showSettled, setShowSettled] = useState(false);
  const groups = useLiveQuery(() => loadChunkIssueGroups(reports), [reports]);
  const visible = groups?.filter((group) => showSettled || group.status === 'open');
  // Particle checks and meaning choices are no longer generated (2026-11-28), so with no stored
  // reports left there is nothing to show; old rows still appear here until settled.
  if (groups && groups.length === 0) return null;
  return (
    <section className="panel stack">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>Authoring issues (chunks &amp; meanings)</h2>
        <label className="row muted" style={{ gap: '0.25rem' }}>
          <input type="checkbox" checked={showSettled} onChange={(event) => setShowSettled(event.target.checked)} />
          Show settled
        </label>
      </div>
      <p className="muted" style={{ margin: 0 }}>
        Older assistant flags from particle checks / meaning choices (no longer generated), grouped by pattern.
        &ldquo;Not an issue&rdquo; also stops the same pattern being filed on later imports.
      </p>
      {groups === undefined ? (
        <p className="muted">Loading…</p>
      ) : visible!.length === 0 ? (
        <p className="muted">No {showSettled ? '' : 'open '}authoring issues.</p>
      ) : (
        <div className="stack" style={{ gap: '0.5rem' }}>
          {visible!.map((group) => (
            <div key={group.key} className="list-card stack">
              <div className="muted">
                {group.source === 'meaning_checks' ? 'meaning check' : 'particle check'} · {group.reports.length}{' '}
                {group.reports.length === 1 ? 'sentence' : 'sentences'}
              </div>
              <div className="jp">{group.note}</div>
              {group.examples.map((example) => (
                <div key={example.sentenceId} className="muted" style={{ fontSize: '0.85rem' }}>
                  {example.chunks.length ? example.chunks.join(' | ') : example.japanese}
                  {example.bookId ? (
                    <>
                      {' '}
                      <Link to={`/books/${example.bookId}/analyze/${example.sentenceId}`}>Open</Link>
                    </>
                  ) : null}
                </div>
              ))}
              {group.reports.length > group.examples.length ? (
                <div className="muted">+{group.reports.length - group.examples.length} more</div>
              ) : null}
              <div className="row" style={{ justifyContent: 'flex-end', gap: '0.5rem' }}>
                {group.status === 'open' ? (
                  <>
                    <button type="button" onClick={() => void settleChunkIssueReports(group.reports.map((r) => r.id), 'dismissed')}>
                      Not an issue
                    </button>
                    <button type="button" onClick={() => void settleChunkIssueReports(group.reports.map((r) => r.id), 'resolved')}>
                      Mark resolved
                    </button>
                  </>
                ) : (
                  <span className="muted">{group.status === 'dismissed' ? 'Dismissed' : 'Resolved'}</span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export function CardIssuesPage() {
  const [showResolved, setShowResolved] = useState(false);
  const [showResolvedSync, setShowResolvedSync] = useState(false);
  // One read of the chunk-issue table shared by the three sections (each used to re-read it).
  const chunkReports = useLiveQuery(() => listChunkIssueReports(), []);
  const items = useLiveQuery(() => listCardIssueReportsWithContext(), []);
  const visible = items?.filter(
    (item) => showResolved || item.report.status === 'open',
  );
  const syncItems = useLiveQuery(() => listSyncIssueReports(), []);
  const visibleSync = syncItems?.filter(
    (report) => showResolvedSync || report.status === 'open',
  );

  return (
    <div className="stack">
      {chunkReports ? (
        <>
          <ReadingChecksSection reports={chunkReports} />
          <AudioAlignmentSection reports={chunkReports} />
          <ChunkIssuesSection reports={chunkReports} />
        </>
      ) : null}
      <section className="panel stack">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0 }}>Sync &amp; analysis issues</h2>
          <label className="row muted" style={{ gap: '0.25rem' }}>
            <input
              type="checkbox"
              checked={showResolvedSync}
              onChange={(event) => setShowResolvedSync(event.target.checked)}
            />
            Show resolved
          </label>
        </div>
        {syncItems === undefined ? (
          <p className="muted">Loading…</p>
        ) : visibleSync!.length === 0 ? (
          <p className="muted">
            No {showResolvedSync ? '' : 'open '}sync issues reported.
          </p>
        ) : (
          <div className="stack" style={{ gap: '0.5rem' }}>
            {visibleSync!.map((report) => (
              <div key={report.id} className="list-card stack">
                <div className="muted">
                  {report.conflictEntity
                    ? `${report.conflictEntity} · ${report.conflictRecordId}`
                    : 'General'}{' '}
                  · {new Date(report.createdAt).toLocaleString()}
                </div>
                <div>{report.note}</div>
                <DiagnosticsDetails label="Diagnostics snapshot" text={report.diagnosticsSnapshot} />
                <div className="row" style={{ justifyContent: 'flex-end' }}>
                  {report.status === 'open' ? (
                    <button
                      type="button"
                      onClick={() => void resolveSyncIssueReport(report.id)}
                    >
                      Mark resolved
                    </button>
                  ) : (
                    <span className="muted">Resolved</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
      <section className="panel stack">
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0 }}>Reported issues</h2>
          <label className="row muted" style={{ gap: '0.25rem' }}>
            <input
              type="checkbox"
              checked={showResolved}
              onChange={(event) => setShowResolved(event.target.checked)}
            />
            Show resolved
          </label>
        </div>
        {items === undefined ? (
          <p className="muted">Loading…</p>
        ) : visible!.length === 0 ? (
          <p className="muted">
            No {showResolved ? '' : 'open '}issues reported.
          </p>
        ) : (
          <div className="stack" style={{ gap: '0.5rem' }}>
            {visible!.map(({ report, sentence, bookId, vocabularyExpression }) => (
              <div key={report.id} className="list-card stack">
                {sentence ? <div className="jp">{sentence.japanese}</div> : null}
                <div className="muted">
                  {report.activityType} · {new Date(report.createdAt).toLocaleString()}
                </div>
                <div>{report.note}</div>
                {report.diagnostics ? (
                  <DiagnosticsDetails label="Captured diagnostics" text={report.diagnostics} />
                ) : null}
                <div
                  className="row"
                  style={{ gap: '0.75rem', flexWrap: 'wrap' }}
                >
                  <Link to={`/study-items/${report.studyItemId}`}>View card</Link>
                  {bookId && report.sentenceId ? (
                    <Link to={`/books/${bookId}/analyze/${report.sentenceId}`}>
                      Open in Analyze
                    </Link>
                  ) : null}
                  {vocabularyExpression ? (
                    <Link
                      to={`/vocabulary?q=${encodeURIComponent(vocabularyExpression)}`}
                    >
                      Find in vocabulary
                    </Link>
                  ) : null}
                </div>
                <div className="row" style={{ justifyContent: 'flex-end' }}>
                  {report.status === 'open' ? (
                    <button
                      type="button"
                      onClick={() => void resolveCardIssueReport(report.id)}
                    >
                      Mark resolved
                    </button>
                  ) : (
                    <span className="muted">Resolved</span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
