/**
 * A YouTube video on a line of its own shows on the canvas as the video's
 * still, linked to it (youtube.ts; Jamie, WT356, 2026-12-06).
 */
import { expect, test } from '@playwright/test';
import { ISSUE, open, reset, store } from './helpers.ts';

test.beforeEach(() => reset());

test('a video line shows as its still, linked to the video', async ({ page }) => {
  const row = store.getIssue(ISSUE)!;
  const post = row.doc.items['journal-long']!;
  post.body = `${post.body}\n\nhttps://youtu.be/dQw4w9WgXcQ`;
  store.saveIssue(row.doc);
  await open(page);
  const card = page.locator('[data-anchor="journal-long"] a.yt-card');
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute('href', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  await expect(card.locator('img')).toHaveAttribute('src', 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
  await expect(card).toContainText('YouTube video');
});
