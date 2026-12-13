import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';

import { getDb, resetDbForTests } from '../src/db/database';
import { listChunkIssueReports, reportChunkIssues } from '../src/db/repository';
import type { Sentence } from '../src/domain/types';
import { createId } from '../src/lib/ids';
import { CardIssuesPage } from '../src/pages/CardIssuesPage';
import { withAppProviders } from '../src/test/providers';

function renderPage() {
  return render(
    withAppProviders(
      <MemoryRouter>
        <CardIssuesPage />
      </MemoryRouter>,
    ),
  );
}

describe('CardIssuesPage reading checks', () => {
  beforeEach(() => {
    resetDbForTests(`issues-reading-${createId('db')}`);
  });

  it('shows each open reading flag on its sentence card and applies the chosen reading', async () => {
    const sentenceId = createId('sent');
    await getDb().sentences.put({
      id: sentenceId,
      japanese: 'その他にも',
      inlineReading: 'その他[た]にも',
      readingOnly: 'そのたにも',
    } as Sentence);
    await reportChunkIssues('meaning_checks', [
      { sentenceId, chunks: [], note: 'Reading check — 他: furigana た, assistant ほか' },
    ]);

    renderPage();
    expect(await screen.findByText(/Reading checks \(1\)/)).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Use ほか' }));

    await waitFor(async () => {
      expect((await getDb().sentences.get(sentenceId))?.inlineReading).toBe('その他[ほか]にも');
      // The report is resolved after the sentence write, so wait for it too.
      expect((await listChunkIssueReports())[0]!.status).toBe('resolved');
    });
  });

  it('keeps non-reading authoring issues in the grouped section', async () => {
    await reportChunkIssues('particle_checks', [
      { sentenceId: 's1', chunks: ['に', 'なる'], note: 'に | なる → になる (x)' },
    ]);
    renderPage();
    expect(await screen.findByText('Authoring issues (chunks & meanings)')).toBeInTheDocument();
    expect(screen.queryByText(/Reading checks/)).not.toBeInTheDocument();
  });

  it("keeps a sync report's diagnostics snapshot out of the page until it is opened", async () => {
    await getDb().syncIssueReports.put({
      id: createId('sync_issue'),
      note: 'slow page',
      diagnosticsSnapshot: 'SNAPSHOT-BODY',
      status: 'open',
      createdAt: '2026-12-13T00:00:00.000Z',
      updatedAt: '2026-12-13T00:00:00.000Z',
    });
    renderPage();
    const summary = await screen.findByText('Diagnostics snapshot');
    expect(screen.queryByText('SNAPSHOT-BODY')).not.toBeInTheDocument();
    await userEvent.click(summary);
    expect(await screen.findByText('SNAPSHOT-BODY')).toBeInTheDocument();
  });
});
