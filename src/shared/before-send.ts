/**
 * What changed under the issue just before it goes out (editing review,
 * 2026-12-06). On WT356 a Hide pressed for Close took the promoted Throwing
 * Wood post out of every edition a minute before the send, and a Pinboard
 * write that failed on a dropped connection stayed failed through all three
 * legs; both were found after, and every leg went again. The Send view says
 * these at the top, and Send all names them in its confirm.
 *
 * Two kinds of line, each pointing at an item:
 *   - something taken out in the last hour and still out: hidden from every
 *     edition, left out of one, or held out;
 *   - an edit that has not reached its source: a write that failed, or one
 *     in conflict. The editions carry the edit; the blog post or bookmark
 *     does not, and the archive reads those.
 * A section whose every item is hidden is said by silentSections already.
 */
import type { IssueEvent } from './events.ts';
import type { IssueDoc, Item } from './types.ts';
import { CHANNELS } from './types.ts';
import { heldOut, outOfWindow, windowOf } from './render/plan.ts';

export interface BeforeSend {
  anchor: string;
  name: string;
  what: string;
}

/** How far back a taking-out counts as just now. */
export const RECENT_MS = 60 * 60 * 1000;

/** An item's name for a line: its title, else the start of its words. */
export function itemLabel(item: Item, id: string): string {
  const text = String(item.title ?? item.label ?? item.commentary ?? item.body ?? id)
    .replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  return text.length > 50 ? `${text.slice(0, 49)}…` : text || id;
}

function ago(at: string, now: number): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(at)) / 60_000));
  return minutes < 1 ? 'just now' : `${minutes} min ago`;
}

export function beforeSending(doc: IssueDoc, events: IssueEvent[], now = Date.now()): BeforeSend[] {
  const w = windowOf(doc);
  const lines: BeforeSend[] = [];
  const seen = new Set<string>();
  const orphans = new Set(doc.orphans ?? []);

  // Newest first: an item's latest act decides, and a Show after a Hide
  // leaves nothing to say because the item is no longer out.
  const recent = [...events]
    .filter((e) => e.anchor && now - Date.parse(e.at) <= RECENT_MS)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  for (const e of recent) {
    const id = e.anchor!;
    const item = doc.items[id];
    if (!item || seen.has(id) || outOfWindow(item, w)) continue;
    const data = e.data ?? {};
    let what = '';
    if (e.kind === 'channels' && data.visible === false && heldOut(item)) {
      what = 'hidden from every edition';
    } else if (e.kind === 'channels' && data.on === false && typeof data.channel === 'string'
      && !item.channels[data.channel as (typeof CHANNELS)[number]] && !heldOut(item)) {
      what = `left out of the ${data.channel} edition`;
    } else if (e.kind === 'structure' && data.action === 'hold-out' && orphans.has(id)) {
      what = 'held out';
    }
    if (!what) continue;
    seen.add(id);
    lines.push({ anchor: id, name: itemLabel(item, id), what: `${what}, ${ago(e.at, now)}` });
  }

  for (const [id, item] of Object.entries(doc.items)) {
    if (seen.has(id) || orphans.has(id) || outOfWindow(item, w)) continue;
    if (item.sync_state === 'failed') {
      lines.push({ anchor: id, name: itemLabel(item, id), what: `not written to ${item.source}; Retry in the inspector` });
    } else if (item.sync_state === 'conflict') {
      lines.push({ anchor: id, name: itemLabel(item, id), what: `in conflict with ${item.source}; Keep mine or Take theirs` });
    }
  }
  return lines;
}
