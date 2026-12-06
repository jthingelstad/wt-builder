/**
 * What the Send view says changed just before the issue goes out (editing
 * review, 2026-12-06): on WT356 a Hide and a failed Pinboard write both went
 * out unseen, and every leg was sent again.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { IssueDoc } from '../src/shared/types.ts';
import type { IssueEvent } from '../src/shared/events.ts';
import { beforeSending, RECENT_MS } from '../src/shared/before-send.ts';

const fixture = () =>
  JSON.parse(readFileSync(fileURLToPath(new URL('../fixtures/representative-issue.json', import.meta.url)), 'utf8')) as IssueDoc;

const NOW = Date.parse('2026-05-23T14:00:00Z');
let n = 0;
const event = (minutesAgo: number, e: Partial<IssueEvent>): IssueEvent => ({
  id: ++n, at: new Date(NOW - minutesAgo * 60_000).toISOString(), kind: 'channels', actor: 'jamie', summary: '', ...e,
});
const OFF = { website: false, email: false, audio: false };

/** The fixture with its write-backs settled, so only what a test sets is said. */
function settled(): IssueDoc {
  const doc = fixture();
  for (const item of Object.values(doc.items)) {
    if (item.sync_state === 'failed' || item.sync_state === 'conflict') item.sync_state = 'synced';
  }
  return doc;
}

describe('beforeSending', () => {
  it('says nothing when nothing changed', () => {
    expect(beforeSending(settled(), [], NOW)).toEqual([]);
  });

  it('names an item hidden in the last hour and still hidden', () => {
    const doc = settled();
    doc.items['journal-long']!.channels = { ...OFF };
    const lines = beforeSending(doc, [event(4, { anchor: 'journal-long', data: { visible: false } })], NOW);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ anchor: 'journal-long', what: 'hidden from every edition, 4 min ago' });
  });

  it('says nothing once it is shown again, or when the hiding was long ago', () => {
    const doc = settled();
    expect(beforeSending(doc, [event(4, { anchor: 'journal-long', data: { visible: false } })], NOW)).toEqual([]);
    doc.items['journal-long']!.channels = { ...OFF };
    const old = event(RECENT_MS / 60_000 + 5, { anchor: 'journal-long', data: { visible: false } });
    expect(beforeSending(doc, [old], NOW)).toEqual([]);
  });

  it('names an item left out of one edition, and one held out', () => {
    const doc = settled();
    doc.items['journal-boat']!.channels.audio = false;
    doc.orphans = [...(doc.orphans ?? []), 'journal-pizza'];
    const lines = beforeSending(doc, [
      event(2, { anchor: 'journal-boat', data: { channel: 'audio', on: false } }),
      event(9, { kind: 'structure', anchor: 'journal-pizza', data: { action: 'hold-out' } }),
    ], NOW);
    expect(lines.map((l) => l.what)).toEqual(['left out of the audio edition, 2 min ago', 'held out, 9 min ago']);
  });

  it('names an edit that has not reached its source', () => {
    const doc = settled();
    doc.items['briefly-forge']!.sync_state = 'failed';
    doc.items['journal-list']!.sync_state = 'conflict';
    const lines = beforeSending(doc, [], NOW);
    expect(lines.map((l) => [l.anchor, l.what])).toEqual([
      ['journal-list', 'in conflict with Micro.blog; Keep mine or Take theirs'],
      ['briefly-forge', 'not written to Pinboard; Retry in the inspector'],
    ].sort((a, b) => Object.keys(doc.items).indexOf(a[0]!) - Object.keys(doc.items).indexOf(b[0]!)));
  });
});
