/**
 * The read side of the mirror: what changed at the source since the sweep
 * that brought an item in.
 *
 * Pinboard and Micro.blog are the CMS. A Briefly item's commentary IS the
 * bookmark's extended text; a Journal item's body IS the post. Write-back
 * carries builder → source; this carries source → builder, with
 * `source_snapshot` — the copy taken at sweep time — as the merge base:
 *
 *   - source changed, local unedited → adopt the source's words
 *   - local changed, source unchanged → leave it; write-back owns it
 *   - both changed to the same text   → converged; just move the base
 *   - both changed differently        → `conflict`; the local copy is kept
 *   - source record deleted           → `gone`; the local copy is kept
 *
 * A `forked` item is the newsletter's own copy and is not mirrored at all:
 * nothing here touches it, not even a deletion at the source.
 *
 * Nothing here deletes: this module marks. The sweep acts on the mark —
 * since 2026-09-20 a `gone` item is dropped from the issue (issue.ts
 * pruneGone), because deleting the bookmark at Pinboard is the editorial
 * act. A conflict is still only surfaced.
 */

import type { Item } from '../shared/types.ts';

/** The source's current values for the fields the mirror owns. */
export interface RemoteFields {
  title?: string;
  commentary?: string;
  body?: string;
  tags?: string[];
  /** Pinboard's `toread`/`shared` — owned by the bookmark, never by the issue. */
  flags?: Record<string, string>;
}

export type ReconcileOutcome = 'unchanged' | 'refreshed' | 'gone' | 'conflict';

type Mirrored = 'title' | 'commentary' | 'body' | 'tags';

const MIRRORED: Record<string, Mirrored[]> = {
  Pinboard: ['title', 'commentary', 'tags'],
  'Micro.blog': ['title', 'body'],
};

export function norm(v: unknown): string {
  if (Array.isArray(v)) return v.join(' ').trim();
  return unautolink(String(v ?? '')).replace(/\r\n?/g, '\n').trim();
}

const AUTOLINK = /\[([^\]\s]+)\]\((https?:\/\/[^)\s]+)\)/g;

/**
 * Micro.blog stores a bare URL as a link that names it:
 * `https://www.youtube.com/watch?v=…` comes back from `q=source` as
 * `[www.youtube.com/watch](https://www.youtube.com/watch?v=…)` (WT356, the
 * Throwing Wood post, 2026-12-05). Compared as written, every write after
 * the first read as an edit at Micro.blog, and the post sat in conflict for
 * a day. A link whose label is the address itself, at least its whole host,
 * compares as the bare address. A label of Jamie's words never does.
 */
export function unautolink(text: string): string {
  return text.replace(AUTOLINK, (link, label: string, url: string) => {
    const target = url.replace(/^https?:\/\//i, '');
    const bare = label.replace(/^https?:\/\//i, '');
    const host = target.split(/[/?#]/)[0]!;
    return bare.length >= host.length && target.startsWith(bare) ? url : link;
  });
}

/**
 * Has the source moved since the sweep that took this item's snapshot?
 * Write-back asks this before replacing the record: a remote that no longer
 * matches the base means an edit happened there that no scan has seen, and
 * writing over it would lose it with no conflict ever surfacing — afterward
 * both sides match, so the reconcile has nothing left to catch. A field
 * that already holds this item's own words did not move against it: an
 * earlier write landed and its answer was lost, and Retry should finish.
 */
export function sourceMoved(item: Item, remote: RemoteFields): boolean {
  const fields = MIRRORED[item.source];
  if (!fields) return false;
  const snapshot = item.source_snapshot ?? {};
  return fields.some((f) => norm(remote[f]) !== norm(snapshot[f]) && norm(remote[f]) !== norm(item[f]));
}

/**
 * Merge one item against its source. Mutates the item (fields, snapshot,
 * `sync_state`, `sync_error`) and reports what happened. `remote: null` means
 * the source record no longer exists — callers must pass null only when the
 * source definitively answered, never on an API failure.
 */
export function reconcileItem(item: Item, remote: RemoteFields | null): ReconcileOutcome {
  const fields = MIRRORED[item.source];
  if (!fields || item.sync_state === 'forked') return 'unchanged';

  if (remote === null) {
    if (item.sync_state === 'gone') return 'unchanged';
    item.sync_state = 'gone';
    item.sync_error = `deleted at ${item.source}; your copy is kept`;
    return 'gone';
  }

  const snapshot = (item.source_snapshot ??= {});
  const conflicts: string[] = [];
  let refreshed = false;

  for (const f of fields) {
    const local = norm(item[f]);
    const base = norm(snapshot[f]);
    const theirs = norm(remote[f]);
    if (theirs === base) continue; // the source did not move
    if (local === base || local === theirs) {
      const value = f === 'tags' ? (remote.tags ?? []) : (remote[f] ?? '');
      if (local !== theirs) (item as unknown as Record<string, unknown>)[f] = value;
      snapshot[f] = value;
      refreshed = true;
    } else {
      conflicts.push(f);
    }
  }

  // The bookmark owns its flags. Refreshing them here is what keeps a later
  // write-back replaying what is true now, not what was true at sweep time.
  if (item.source === 'Pinboard' && remote.flags) item.source_flags = { ...remote.flags };

  if (conflicts.length) {
    item.sync_state = 'conflict';
    item.sync_error = `edited both here and at ${item.source} (${conflicts.join(', ')}); your copy is kept until you choose`;
    return 'conflict';
  }

  // Is a local edit still waiting to be written back?
  const pending = fields.some((f) => norm(item[f]) !== norm(snapshot[f]));

  if (item.sync_state === 'gone' || item.sync_state === 'conflict') {
    // The source record is back (or the sides converged); the mark comes off.
    item.sync_state = pending ? 'local' : 'synced';
    delete item.sync_error;
  }
  if (refreshed && !pending) {
    item.sync_state =
      item.source === 'Pinboard' && !norm(item.commentary) ? 'needs_commentary' : 'synced';
    delete item.sync_error;
  }
  return refreshed ? 'refreshed' : 'unchanged';
}

/** Does the item still say exactly these values in every field the mirror owns? */
export function holds(item: Item, values: Item | Record<string, unknown>): boolean {
  const said = values as Record<string, unknown>;
  return (MIRRORED[item.source] ?? []).every((f) => norm(item[f]) === norm(said[f]));
}

/** The source's values for the fields the mirror owns — what a snapshot holds. */
function mirroredOf(item: Item, remote: RemoteFields): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of MIRRORED[item.source] ?? []) out[f] = f === 'tags' ? [...(remote.tags ?? [])] : (remote[f] ?? '');
  return out;
}

/**
 * Fork an item from its source: from here on its words are the issue's own.
 * Whatever was waiting to be written, or in conflict, is let go — the source
 * keeps what it has. The snapshot stays as the last copy both sides shared,
 * which is what the Inspector's "as imported" line compares against.
 */
export function fork(item: Item): void {
  item.sync_state = 'forked';
  delete item.sync_error;
}

/**
 * The way out of `conflict`, Jamie's side: the source as it stands now
 * becomes the merge base, so the compare-and-set lets the local copy be
 * written over it. The caller writes it. Mutates the item.
 */
export function keepMine(item: Item, remote: RemoteFields): void {
  item.source_snapshot = mirroredOf(item, remote);
  if (item.source === 'Pinboard' && remote.flags) item.source_flags = { ...remote.flags };
  item.sync_state = 'syncing';
  delete item.sync_error;
}

/**
 * The way out of `conflict`, the source's side: its fields replace the
 * local copy and become the merge base. Mutates the item.
 */
export function takeTheirs(item: Item, remote: RemoteFields): void {
  const theirs = mirroredOf(item, remote);
  for (const [f, value] of Object.entries(theirs)) {
    // An absent title stays absent: '' and undefined are the same words.
    if (norm((item as unknown as Record<string, unknown>)[f]) !== norm(value)) {
      (item as unknown as Record<string, unknown>)[f] = value;
    }
  }
  item.source_snapshot = theirs;
  if (item.source === 'Pinboard' && remote.flags) item.source_flags = { ...remote.flags };
  item.sync_state = item.source === 'Pinboard' && !norm(item.commentary) ? 'needs_commentary' : 'synced';
  delete item.sync_error;
}
