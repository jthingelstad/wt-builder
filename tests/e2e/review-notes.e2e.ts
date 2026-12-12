/**
 * A PROOF note anchored in a photo's caption or an echo's Ask question is
 * shown, not pruned. The notes panel used to test only title, body,
 * commentary and label, so these notes vanished before Jamie saw them and
 * the typo shipped (review 2026-09-27, §5). The review is seeded into the
 * store; nothing calls the model.
 */
import { expect, test } from '@playwright/test';
import { ISSUE, open, reset, store } from './helpers.ts';

test.beforeEach(() => reset());

test('caption, place and Ask-question PROOF notes reach the margin', async ({ page }) => {
  const { doc } = store.getIssue(ISSUE)!;
  doc.review = {
    summary: 'Three mechanical errors.',
    at: new Date().toISOString(),
    passes: { proof: true, judgement: false },
    notes: [
      { kind: 'PROOF', item_id: 'photo-1', text: 'CAPTION-NOTE: "sun coming down" reads oddly.', was: 'sun coming down', now: 'sun going down' },
      { kind: 'PROOF', item_id: 'photo-1', text: 'PLACE-NOTE: check the town.', was: 'Warsaw, MN', now: 'Warsaw, Minnesota' },
      { kind: 'PROOF', item_id: 'echo-building', text: 'ASK-NOTE: "about" reads better as "on".', was: 'thinking about building', now: 'thinking on building' },
    ],
  };
  store.saveIssue(doc);

  await open(page);
  await expect(page.locator('.count-badge')).toHaveText('3');
  await page.getByRole('button', { name: /^Review/ }).click();
  for (const text of ['CAPTION-NOTE', 'PLACE-NOTE', 'ASK-NOTE']) {
    await expect(page.locator('.note-body', { hasText: text }).first()).toBeVisible();
  }
});

/**
 * The read says whether the issue can go, and the next read is told what
 * Jamie did with this one's notes (2026-12-12). Read again is intercepted:
 * the test asserts what the editor sends and never reaches the model.
 */
test('the verdict leads the read bar, and Read again sends what was ignored', async ({ page }) => {
  const { doc } = store.getIssue(ISSUE)!;
  const at = new Date().toISOString();
  doc.review = {
    summary: 'A coherent issue.',
    verdict: 'ready_with_notes',
    at,
    passes: { proof: true, judgement: true },
    notes: [
      { kind: 'PROOF', item_id: 'photo-1', text: 'CAPTION-NOTE', was: 'sun coming down', now: 'sun going down' },
      { kind: 'LENGTH', item_id: 'photo-1', text: 'LENGTH-NOTE: a light issue.', weight: 'consider' },
    ],
  };
  store.saveIssue(doc);

  await open(page);
  await page.getByRole('button', { name: /^Review/ }).click();
  await expect(page.locator('.read-card .verdict')).toHaveText(
    'Ready to send once the proof fix is in. The other notes are yours to take or leave.',
  );
  await expect(page.locator('.note', { hasText: 'LENGTH-NOTE' }).locator('.note-weight')).toHaveText('CONSIDER');

  await page.locator('.note', { hasText: 'LENGTH-NOTE' }).getByRole('button', { name: 'Ignore this note' }).click();

  let sent: unknown = null;
  await page.route('**/api/issues/*/review', async (route) => {
    sent = route.request().postDataJSON();
    await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'not in a test' }) });
  });
  await page.locator('.read-card').getByRole('button', { name: 'Read again' }).click();
  await expect.poll(() => sent).toEqual({ cleared_for: at, cleared: [{ index: 1, how: 'ignored' }] });
});
