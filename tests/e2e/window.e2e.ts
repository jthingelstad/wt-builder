/**
 * A date or window change says what it takes out before it does (editing
 * review, 2026-12-06): on WT356 a date move and a Re-scan dropped 14 items
 * with nothing but a log line. Opening a draft drops nothing; a Re-scan
 * Jamie presses asks first.
 */
import { expect, test } from '@playwright/test';
import { ISSUE, open, reset, store } from './helpers.ts';

test.beforeEach(() => reset());

test('items the window left are named, kept on open, and leave only on a Re-scan that was asked', async ({ page }) => {
  const row = store.getIssue(ISSUE)!;
  row.doc.issue.publication_date = '2026-05-30';
  store.saveIssue(row.doc);
  const present = () => Boolean(store.getIssue(ISSUE)!.doc.items['journal-boat']);

  await open(page);
  const notice = page.getByTestId('window-leaving');
  await expect(notice).toContainText('6 items are outside this window');
  await expect(notice).toContainText('a 14-day window keeps them');
  // The scan opening a draft ran, and took nothing out.
  expect(present()).toBe(true);

  const rescan = page.getByRole('button', { name: 'Re-scan' });
  page.once('dialog', (d) => {
    expect(d.message()).toContain('6 items are outside this window');
    void d.dismiss();
  });
  await rescan.click();
  await expect(rescan).toBeEnabled();
  expect(present()).toBe(true);

  page.once('dialog', (d) => void d.accept());
  await rescan.click();
  await expect.poll(present).toBe(false);
  await expect(notice).toHaveCount(0);
});
