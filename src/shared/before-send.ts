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
 *     edition, left out of one, held out, or a section removed with the
 *     links and posts it held;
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
  /**
   * The canvas draws a row for it, so the line can take Jamie there. A
   * held-out item and a removed section have none (Codex on #25): their
   * line says how they come back instead.
   */
  jump: boolean;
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
    const data = e.data ?? {};
    // A section removed: the links and posts it held went to held-out with it.
    if (e.kind === 'structure' && data.action === 'remove-section' && Array.isArray(data.items)) {
      if (seen.has(id) || doc.nodes.some((n) => n.id === id)) continue;
      const gone = (data.items as string[]).filter((i) => orphans.has(i) && doc.items[i] && !outOfWindow(doc.items[i]!, w));
      seen.add(id);
      for (const i of gone) seen.add(i);
      if (!gone.length) continue;
      lines.push({
        anchor: id, jump: false, name: String(data.label ?? id),
        what: `section removed with ${gone.length} ${gone.length === 1 ? 'item' : 'items'}, ${ago(e.at, now)}; adding the section again brings ${gone.length === 1 ? 'it' : 'them'} back`,
      });
      continue;
    }
    const item = doc.items[id];
    if (!item || seen.has(id) || outOfWindow(item, w)) continue;
    let what = '';
    let jump = true;
    // Hide, or the last edition switched off on its own (Codex on #25): out
    // of every edition either way.
    if (e.kind === 'channels' && (data.visible === false || data.on === false) && heldOut(item)) {
      what = 'hidden from every edition';
    } else if (e.kind === 'channels' && data.on === false && typeof data.channel === 'string'
      && !item.channels[data.channel as (typeof CHANNELS)[number]] && !heldOut(item)) {
      what = `left out of the ${data.channel} edition`;
    } else if (e.kind === 'structure' && data.action === 'hold-out' && orphans.has(id)) {
      // Not on the canvas: it comes back from its source.
      jump = false;
      what = item.source === 'Pinboard' ? 'held out; take _exclude off the bookmark to put it back' : 'held out';
    }
    if (!what) continue;
    seen.add(id);
    lines.push({ anchor: id, jump, name: itemLabel(item, id), what: `${what}, ${ago(e.at, now)}` });
  }

  // A write that has not landed is said even for an item taken out just now
  // (Codex on #25): the editions still carry the edit the source lacks. One
  // line an item, its two reasons joined.
  for (const [id, item] of Object.entries(doc.items)) {
    if (orphans.has(id) || outOfWindow(item, w)) continue;
    const sync = item.sync_state === 'failed'
      ? `not written to ${item.source}; Retry in the inspector`
      : item.sync_state === 'conflict' ? `in conflict with ${item.source}; Keep mine or Take theirs` : '';
    if (!sync) continue;
    const taken = lines.find((l) => l.anchor === id);
    if (taken) taken.what = `${taken.what}; ${sync}`;
    else lines.push({ anchor: id, jump: true, name: itemLabel(item, id), what: sync });
  }
  return lines;
}
