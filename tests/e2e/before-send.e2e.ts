/**
 * The Send view says what changed just before the send (editing review,
 * 2026-12-06): on WT356 a Hide and a failed Pinboard write went out unseen.
 */
import { expect, test } from '@playwright/test';
import { ISSUE, open, reset, store } from './helpers.ts';

test.beforeEach(() => reset());

test('a Hide just now and a write that failed are said at the top of Send, and in Send all', async ({ page }) => {
  await open(page);
  const row = page.locator('[data-anchor="journal-long"]').first();
  await row.hover();
  await row.getByRole('button', { name: 'Inspect' }).click();
  const panel = page.locator('aside.panel');
  page.once('dialog', (d) => void d.accept());
  await panel.getByRole('button', { name: 'Hide…' }).click();
  await expect.poll(() => store.getIssue(ISSUE)!.doc.items['journal-long']!.channels.website).toBe(false);

  // A podcast already out lets Send all run the rest (an unapproved one stops it).
  const audio = { audio_url: 'https://files.thingelstad.com/weekly-thing/audio/wt350.mp3' };
  store.recordSend(ISSUE, 'podcast', { status: 'sent', at: '2026-09-26T13:00:00Z', url: audio.audio_url, audio });

  await open(page, '/send');
  const line = page.getByTestId('before-send');
  await expect(line).toContainText('hidden from every edition');
  // The fixture's failed Pinboard write is there too.
  await expect(line).toContainText('not written to Pinboard');

  let asked = '';
  page.once('dialog', (d) => { asked = d.message(); void d.dismiss(); });
  await page.getByRole('button', { name: /Send all four|Send the rest/ }).click();
  await expect.poll(() => asked).toContain('Before it goes:');
  expect(asked).toContain('hidden from every edition');
});

test('nothing is said when nothing changed', async ({ page }) => {
  const row = store.getIssue(ISSUE)!;
  for (const item of Object.values(row.doc.items)) {
    if (item.sync_state === 'failed' || item.sync_state === 'conflict') item.sync_state = 'synced';
  }
  store.saveIssue(row.doc);
  await open(page, '/send');
  await expect(page.locator('.send-clear.send-checks, .send-warn.send-checks').first()).toBeVisible();
  await expect(page.getByTestId('before-send')).toHaveCount(0);
});
