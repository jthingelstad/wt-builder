/**
 * What a date or window change takes out of the issue is said before it
 * happens (editing review, 2026-12-06): a date move dropped 45 items from
 * WT355 and 14 from WT356 with nothing but a log line.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { IssueDoc } from '../src/shared/types.ts';
import { leavingNotice, leavingWindow, windowKeeping } from '../src/shared/render/plan.ts';
import { applySweep, setPublicationDate } from '../src/server/issue.ts';
import { issueWindow } from '../src/shared/dates.ts';

const fixture = () =>
  JSON.parse(readFileSync(fileURLToPath(new URL('../fixtures/representative-issue.json', import.meta.url)), 'utf8')) as IssueDoc;

/** The fixture a week later: its Journal posts (May 16 to 18) fall before the window. */
const movedOn = () => setPublicationDate(fixture(), '2026-05-30');

const JOURNAL = ['journal-long', 'journal-boat', 'journal-pizza', 'journal-list', 'journal-concert', 'journal-excluded'];

describe('what the window no longer admits', () => {
  it('is nothing while the window holds every item', () => {
    expect(leavingWindow(fixture())).toEqual([]);
    expect(leavingNotice(fixture())).toBeNull();
  });

  it('names the syndicated items a date move leaves outside, and the window that keeps them', () => {
    const doc = movedOn();
    expect(leavingWindow(doc).sort()).toEqual([...JOURNAL].sort());
    expect(windowKeeping(doc, leavingWindow(doc))).toBe(14);
    const notice = leavingNotice(doc)!;
    expect(notice.count).toBe(6);
    expect(notice.keep).toBe(14);
    expect(notice.text).toBe('6 items are outside this window and in no edition. '
      + 'The next Re-scan takes them out of the issue for good; a 14-day window keeps them.');
  });

  it('never counts an item whose edit has not reached its source, or a fork', () => {
    const doc = movedOn();
    doc.items['journal-long']!.sync_state = 'failed';
    doc.items['journal-boat']!.sync_state = 'forked';
    expect(leavingWindow(doc)).not.toContain('journal-long');
    expect(leavingWindow(doc)).not.toContain('journal-boat');
  });

  it('offers no window when an item is after the window’s end', () => {
    const doc = setPublicationDate(fixture(), '2026-05-16');
    const ids = leavingWindow(doc);
    expect(ids.length).toBeGreaterThan(0);
    expect(windowKeeping(doc, ids)).toBeNull();
    expect(leavingNotice(doc)!.text).toMatch(/for good\.$/);
  });
});

describe('the scan an open runs', () => {
  const nothingNew = (doc: IssueDoc) => ({
    window: issueWindow(doc.issue.publication_date, doc.issue.window_days), links: [], posts: [],
    bookmarks: new Map(), microblog: null, captureTimes: new Map(), seen: new Map(), unread: [],
  });

  it('keeps what the window left; a Re-scan Jamie presses takes it out', () => {
    const doc = movedOn();
    const kept = applySweep(doc, nothingNew(doc), { prune: false }).doc;
    for (const id of JOURNAL) expect(kept.items[id]).toBeDefined();
    const pruned = applySweep(doc, nothingNew(doc)).doc;
    for (const id of JOURNAL) expect(pruned.items[id]).toBeUndefined();
  });
});
