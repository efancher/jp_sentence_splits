import { expect, test } from '@playwright/test';

const STAGE_A = JSON.stringify({ interpreted_meaning: 'I read a book.', literal_gloss: 'book read', grammar: [], vocabulary: [], issues: [], naturalness: 'natural', ambiguities: [], confidence: 0.9 });
const STAGE_B = JSON.stringify({
  comparison: 'same', verdict: 'fine', meaning_match: 'full', grammar_assessment: 'correct', naturalness_assessment: 'natural',
  target_grammar_assessment: 'not_applicable', positive_feedback: [], issues: [], minimal_correction: null, correction_explanation: null, confidence: 0.8,
});

async function seed(page: import('@playwright/test').Page, variations: unknown[] = []) {
  await page.goto('/#/settings');
  await expect(page.getByRole('button', { name: 'Export all data' })).toBeVisible();
  await page.evaluate(async (extraVariations) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('satori-glossbook');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const tx = db.transaction(['books', 'sentences', 'bookSentences', 'sentenceExtras'], 'readwrite');
    const now = new Date().toISOString();
    tx.objectStore('books').put({ id: 'book', title: '本の物語', archived: false, chapters: [], collapsedChapterIds: [], createdAt: now, updatedAt: now });
    tx.objectStore('sentences').put({ id: 's-0', normalizedKey: 's-0', japanese: '本を読みます。', readingOnly: '', inlineReading: '',
      translation: 'I read a book.', targetVocabulary: [], vocabularySuggestions: [], sourceReferences: [], conflicts: [],
      firstOccurrenceIndex: 0, importBatchIds: [], createdAt: now, updatedAt: now });
    tx.objectStore('bookSentences').put({ id: 'bs-0', bookId: 'book', sentenceId: 's-0', position: 0, status: 'unstarted', addedAt: now });
    tx.objectStore('sentenceExtras').put({ id: 's-0', bookId: 'book', createdAt: now, updatedAt: now,
      productionPrep: { prompt: 'I read a book.', context: { register: 'polite' }, hints: [{ japanese: '本', meaning: 'book' }, { japanese: '読みます', meaning: 'read' }], version: 2, ...(extraVariations.length ? { variations: extraVariations } : {}) } });
    await new Promise<void>((resolve, reject) => { tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error); });
    db.close();
  }, variations);
}

async function openCard(page: import('@playwright/test').Page) {
  await expect(page.getByText('本を読みます。').first()).toBeVisible();
  await page.getByRole('button', { name: 'Walk through' }).first().click();
  const panel = page.getByRole('region', { name: 'Sentence walkthrough' });
  await expect(panel).toContainText('Step 1 of');
  while (await panel.getByRole('button', { name: /^(Continue|Finish)$/ }).isEnabled()) {
    await panel.getByRole('button', { name: /^(Continue|Finish)$/ }).click();
  }
  await panel.getByRole('button', { name: 'Write it in Japanese' }).click();
}

for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
  test(`write-it-in-Japanese: hints, judge, self-rating at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await seed(page);
    const labels = new Map<string, string>();
    await page.route('**/youtube-mining/assist', async (route) => {
      const body = route.request().postDataJSON() as { label?: string };
      const id = `a${labels.size + 1}`;
      labels.set(id, body.label ?? '');
      await route.fulfill({ json: { assistId: id } });
    });
    await page.route('**/youtube-mining/assist/*', async (route) => {
      const id = route.request().url().split('/').pop()!;
      const reply = (labels.get(id) ?? '').includes('analysis') ? STAGE_A : STAGE_B;
      await route.fulfill({ json: { status: 'done', reply, backend: 'codex' } });
    });

    await page.goto('/#/books/book/read');
    await openCard(page);
    const card = page.getByRole('region', { name: 'Write it in Japanese' });
    await expect(card).toContainText('I read a book.');
    // A sentence with no attempts yet starts at its top rung (fill in one blank); pick whole-sentence writing with help.
    await expect(card.getByLabel('Starting support')).toHaveValue('4');
    await card.getByLabel('Starting support').selectOption('2');
    await expect(card.getByLabel('Word hints')).toContainText('book');
    await card.getByLabel('Your Japanese').fill('本を読みます。');
    await card.getByRole('button', { name: 'Check my Japanese' }).click();
    await expect(card.getByRole('status')).toContainText('This works');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await card.getByRole('button', { name: /rate it/i }).click();
    await card.getByRole('button', { name: 'Easy' }).click();
    await expect(card).toContainText('review schedule is unchanged');

    const saved = await page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('satori-glossbook');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const all = <T,>(store: string) => new Promise<T[]>((resolve) => {
        const request = db.transaction(store).objectStore(store).getAll();
        request.onsuccess = () => resolve(request.result as T[]);
      });
      const events = await all<{ action: string; outcome?: string; production?: { vocabHintsOpened: number; startRung?: number } }>('sentenceLearningEvents');
      const reviews = await all<unknown>('reviews');
      db.close();
      return { attempts: events.filter((event) => event.action === 'production_attempt'), reviews: reviews.length };
    });
    expect(saved.attempts).toHaveLength(1);
    expect(saved.attempts[0]).toMatchObject({ outcome: 'got_it', production: { vocabHintsOpened: 2, startRung: 2 } });
    expect(saved.reviews).toBe(0);
  });
}

test('write-it-in-Japanese still works with the box offline', async ({ page }) => {
  await seed(page);
  await page.route('**/youtube-mining/assist', (route) => route.fulfill({ status: 503, json: { detail: 'box is down' } }));
  await page.goto('/#/books/book/read');
  await openCard(page);
  const card = page.getByRole('region', { name: 'Write it in Japanese' });
  await card.getByLabel('Starting support').selectOption('0');
  await card.getByLabel('Your Japanese').fill('本読む');
  await card.getByRole('button', { name: 'Check my Japanese' }).click();
  await expect(card).toContainText(/isn.t available/);
  await card.getByRole('button', { name: 'Show the model' }).click();
  await expect(card).toContainText('本を読みます。');
  await card.getByRole('button', { name: /rate it/i }).click();
  await card.getByRole('button', { name: 'Needed help' }).click();
  await expect(card).toContainText('Recorded');
});

test('a planner Write check link opens straight to the card', async ({ page }) => {
  await seed(page);
  await page.goto('/#/books/book/write/s-0');
  const card = page.getByRole('region', { name: 'Write it in Japanese' });
  await expect(card).toContainText('I read a book.');
  await expect(card.getByLabel('Starting support')).toHaveValue('4');
  await card.getByLabel('Starting support').selectOption('2');
  // Hints already open stay open when the learner lowers the rung.
  await card.getByLabel('Starting support').selectOption('0');
  await expect(card.getByLabel('Word hints')).toContainText('book');
});


test('a variation follow-up changes one thing and is tagged without moving placement', async ({ page }) => {
  await seed(page, [{ dimension: 'negation', prompt: 'I do not read a book.', answer: '本を読みません。' }]);
  await page.route('**/youtube-mining/assist', (route) => route.fulfill({ status: 503, json: { detail: 'box is down' } }));
  await page.goto('/#/books/book/write/s-0');
  const card = page.getByRole('region', { name: 'Write it in Japanese' });
  await card.getByRole('button', { name: 'Show the model' }).click();
  await card.getByRole('button', { name: /rate it/i }).click();
  await card.getByRole('button', { name: 'Easy' }).click();
  await expect(card).toContainText('Recorded');
  await card.getByRole('button', { name: /different negation/i }).click();
  await expect(card).toContainText('I do not read a book.');
  await expect(card).toContainText(/change one thing/i);
  await expect(card.getByLabel('Starting support')).toHaveCount(0);
  await card.getByRole('button', { name: 'Show the model' }).click();
  await expect(card).toContainText('本を読みません。');
  await card.getByRole('button', { name: /rate it/i }).click();
  await card.getByRole('button', { name: 'Easy' }).click();
  await expect(card).toContainText('Recorded');

  const attempts = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('satori-glossbook');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const events = await new Promise<{ action: string; production?: { variation?: string } }[]>((resolve) => {
      const request = db.transaction('sentenceLearningEvents').objectStore('sentenceLearningEvents').getAll();
      request.onsuccess = () => resolve(request.result);
    });
    db.close();
    return events.filter((event) => event.action === 'production_attempt').map((event) => event.production?.variation ?? null);
  });
  expect(attempts).toHaveLength(2);
  expect(attempts).toContain(null);
  expect(attempts).toContain('negation');
});
