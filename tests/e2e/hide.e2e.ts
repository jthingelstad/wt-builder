/**
 * Hide, after WT356 (2026-12-06): a Hide pressed for the Close beside it took
 * the promoted Throwing Wood post out of every edition minutes before the
 * send. The section vanished from the canvas, the outline could not open
 * its item, and the Send view said nothing. Now Close comes first, Hide
 * asks, the emptied section stays on the page with a Show, and Send says it.
 */
import { expect, test } from '@playwright/test';
import { ISSUE, open, reset, store } from './helpers.ts';

test.beforeEach(() => reset());

const channels = () => store.getIssue(ISSUE)!.doc.items['journal-long']!.channels;

test('Hide asks first, and a hidden promoted post stays on the page with Show', async ({ page }) => {
  await open(page);
  const section = page.locator('[data-anchor="promoted-post"]');
  const row = page.locator('[data-anchor="journal-long"]').first();
  await row.hover();
  await row.getByRole('button', { name: 'Inspect' }).click();
  const panel = page.locator('aside.panel');
  const actions = panel.locator('.panel-actions button');
  await expect(actions.first()).toHaveText('Close');

  // Saying no changes nothing.
  page.once('dialog', (d) => d.dismiss());
  await panel.getByRole('button', { name: 'Hide…' }).click();
  await expect(panel).toBeVisible();
  expect(channels()).toEqual({ website: true, email: true, audio: true });

  page.once('dialog', (d) => {
    expect(d.message()).toContain('Minnesota Technology Council');
    void d.accept();
  });
  await panel.getByRole('button', { name: 'Hide…' }).click();
  await expect.poll(() => channels()).toEqual({ website: false, email: false, audio: false });

  // The section stays, faded, saying it prints nothing; its strip opens the
  // Inspector, which now offers Show.
  await expect(section.locator('h2.faded')).toBeVisible();
  await expect(section.getByText('NOTHING HERE PRINTS')).toBeVisible();
  const strip = page.locator('[data-anchor="journal-long"] .held-strip');
  await expect(strip.getByText('NOT IN THIS ISSUE')).toBeVisible();
  await strip.locator('.text').click();
  await expect(panel.getByRole('button', { name: 'Show', exact: true })).toBeVisible();
  await panel.getByRole('button', { name: 'Close' }).click();

  // The strip's Show puts it back in every edition, not only this lens.
  await strip.getByRole('button', { name: 'Show' }).click();
  await expect.poll(() => channels()).toEqual({ website: true, email: true, audio: true });
  await expect(section.getByText('NOTHING HERE PRINTS')).toHaveCount(0);
});

test('the Send view names a section that prints nothing', async ({ page }) => {
  const row = store.getIssue(ISSUE)!;
  row.doc.items['journal-long']!.channels = { website: false, email: false, audio: false };
  store.saveIssue(row.doc);
  await open(page, '/send');
  const warn = page.locator('.send-checks[role="alert"]');
  await expect(warn).toContainText('Prints nothing, every item hidden');
  await expect(warn.getByRole('button', { name: 'Minnesota Technology Council' })).toBeVisible();
});

test('a jump from the Send view leaves the Audio lens for a row it can show', async ({ page }) => {
  const row = store.getIssue(ISSUE)!;
  row.doc.items['journal-long']!.channels = { website: false, email: false, audio: false };
  store.saveIssue(row.doc);
  await open(page);
  await page.locator('.segment').getByRole('button', { name: 'Audio' }).click();
  await page.getByRole('button', { name: 'Publish' }).click();
  await page.locator('.send-checks[role="alert"]').getByRole('button', { name: 'Minnesota Technology Council' }).click();
  await expect(page.locator('.segment').getByRole('button', { name: 'Website' })).toHaveClass(/\bon\b/);
  const strip = page.locator('[data-anchor="journal-long"] .held-strip');
  await expect(strip.getByRole('button', { name: 'Show' })).toBeInViewport();
});
