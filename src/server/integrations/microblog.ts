/**
 * Micro.blog, through Micropub.
 *
 * Reads post *source* — the exact Markdown Jamie wrote — from
 * `micropub?q=source`, rather than the rendered HTML in a feed. Two reasons:
 * the source is what should appear in the newsletter (a feed forces a lossy
 * HTML-to-text conversion), and the same endpoint is what updates a post, so
 * read and write share one interface and one token.
 *
 * Note that Micro.blog's `/posts/all` is NOT this. Despite the name it returns
 * the authenticated user's *timeline* — every account they follow — and
 * sweeping it puts other people's writing into the newsletter.
 */

import type { Candidate, Item } from '../../shared/types.ts';
import { allChannels } from '../../shared/types.ts';
import type { Window } from '../../shared/dates.ts';
import { inWindow } from '../../shared/dates.ts';
import { config, credentials } from '../config.ts';
import { norm, sourceMoved, type RemoteFields } from '../reconcile.ts';

const MICROPUB = 'https://micro.blog/micropub';

interface MicropubProperties {
  url?: string[];
  published?: string[];
  name?: string[];
  content?: (string | { html?: string; markdown?: string })[];
  category?: string[];
  'post-status'?: string[];
}

interface MicropubItem {
  type?: string[];
  properties?: MicropubProperties;
}

function requireToken(): string {
  const token = credentials.microblogToken;
  if (!token) throw new Error('MICROBLOG_API_KEY is not configured');
  return token;
}

function first(values: unknown[] | undefined): string {
  const v = values?.[0];
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object') {
    const o = v as { markdown?: string; html?: string; value?: string };
    return o.markdown ?? o.html ?? o.value ?? '';
  }
  return '';
}

/**
 * A post that says it is something other than published — a draft. An
 * absent post-status is published, as Micropub has it. Jamie does not use
 * drafts, and a read of the account on 2026-09-28 found all 100 posts
 * "published"; this is insurance that a draft never reaches a reader
 * (review 2026-09-27, §3).
 */
export function isUnpublished(item: MicropubItem): boolean {
  const status = item.properties?.['post-status'];
  if (!status?.length) return false;
  return !status.some((s) => String(s).toLowerCase() === 'published');
}

/** Post source for the authenticated blog, newest first. */
export async function fetchSource(limit = 100): Promise<MicropubItem[]> {
  const url = new URL(MICROPUB);
  url.searchParams.set('q', 'source');
  url.searchParams.set('limit', String(limit));

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${requireToken()}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    throw new Error(`Micropub q=source failed: ${res.status} ${res.statusText}`);
  }
  const body = (await res.json()) as { items?: MicropubItem[] };
  return body.items ?? [];
}

/**
 * Posts published inside the window, carrying their Markdown source. `skip`
 * is the blog posts shares made (`sharedBlogUrls`): a post announcing an
 * issue is never offered to the next one's Journal.
 */
export async function sweepMicroblog(window: Window, skip: string[] = []): Promise<Candidate[]> {
  const items = await fetchSource();
  const skipped = new Set(skip.map(sameAddress));

  return items
    .filter((i) => !isUnpublished(i))
    .filter((i) => !skipped.has(sameAddress(first(i.properties?.url))))
    .map((i) => {
      const p = i.properties ?? {};
      const url = first(p.url);
      const published = first(p.published);
      const title = first(p.name).trim();
      const content = first(p.content);
      const candidate: Candidate = {
        id: `microblog:${url}`,
        origin: 'Micro.blog',
        url,
        body: content,
        published_at: published,
        titled: title.length > 0,
        tags: p.category ?? [],
      };
      if (title) candidate.title = title;
      return candidate;
    })
    .filter((c) => c.url && inWindow(c.published_at, window))
    .sort((a, b) => String(a.published_at).localeCompare(String(b.published_at)));
}

/**
 * Every recent post keyed by URL, for reconciliation. `coveredFrom` is the
 * oldest published timestamp the fetch reached: a known item absent from the
 * index counts as deleted only when its own date is inside that coverage —
 * otherwise the fetch simply did not reach back far enough to say.
 */
export async function remoteIndex(): Promise<{
  byUrl: Map<string, RemoteFields>;
  coveredFrom: string | null;
}> {
  const items = await fetchSource();
  const byUrl = new Map<string, RemoteFields>();
  let coveredFrom: string | null = null;
  for (const i of items) {
    // A draft is not on the blog; to the issue it is absent.
    if (isUnpublished(i)) continue;
    const p = i.properties ?? {};
    const url = first(p.url);
    if (!url) continue;
    byUrl.set(url, { title: first(p.name).trim(), body: first(p.content) });
    const published = first(p.published);
    if (published && (!coveredFrom || Date.parse(published) < Date.parse(coveredFrom))) {
      coveredFrom = published;
    }
  }
  return { byUrl, coveredFrom };
}

/**
 * One post's current source, by URL, for the write-back's compare-and-set.
 * Null only when Micro.blog definitively answers that the post is gone; an
 * API failure throws so it can never read as a deletion.
 */
export async function fetchPost(url: string): Promise<RemoteFields | null> {
  const q = new URL(MICROPUB);
  q.searchParams.set('q', 'source');
  q.searchParams.set('url', url);
  const res = await fetch(q, {
    headers: { Authorization: `Bearer ${requireToken()}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 404 || res.status === 400) return null;
  if (!res.ok) throw new Error(`Micropub q=source&url failed: ${res.status} ${res.statusText}`);
  const body = (await res.json()) as { properties?: MicropubProperties };
  const p = body.properties;
  if (!p) return null;
  // The categories ride along for the write-back, which must send them back
  // (see updatePost). They are not mirrored: the issue never edits them.
  return { title: first(p.name).trim(), body: first(p.content), tags: p.category ?? [] };
}

export function candidateToItem(c: Candidate): Item {
  const item: Item = {
    type: 'journal_post',
    authorship: 'syndicated',
    source: 'Micro.blog',
    channels: allChannels(),
    source_id: c.id,
    source_url: c.url,
    // A titled long post is a promotion candidate; promotion stays Jamie's call.
    presentation: 'journal',
    body: c.body,
    sync_state: 'synced',
    source_snapshot: { body: c.body, title: c.title },
  };
  if (c.title) item.title = c.title;
  if (c.tags?.length) item.tags = c.tags;
  if (c.published_at) item.published_at = c.published_at;
  return item;
}

export interface UpdateResult {
  sync_state: Item['sync_state'];
  error?: string;
  /** The read before the write failed: nothing reached the source, so a retry is safe. */
  unread?: true;
}

/**
 * Write an edited post back through Micropub, compare-and-set, on the same
 * terms as Pinboard. Placement, inclusion, and presentation are never
 * written back: those are facts about the issue, not about the post.
 *
 * Guarded by the same flag as Pinboard write-back because it mutates a
 * published post.
 *
 * The post's categories are sent back with the content, as read a moment
 * before. micro.blog empties a post's categories on a replace that names
 * only its content, and the categories are the Librarian's, not the
 * issue's: four posts filed by the Librarian lost theirs to a write-back
 * (two on 2026-10-25, two on 2026-11-14) before this.
 */
export async function updatePost(item: Item): Promise<UpdateResult> {
  if (!item.source_url) return { sync_state: 'failed', error: 'item has no source_url' };
  if (!config.microblogWriteBack) {
    return { sync_state: 'local', error: 'write-back disabled (WT_BUILDER_MICROBLOG_WRITEBACK)' };
  }

  // Compare-and-set, on the same terms as Pinboard: a post edited on the
  // blog since the last scan must not be replaced unseen, and a read that
  // fails writes nothing (review 2026-09-27, §4).
  let categories: string[] = [];
  try {
    const remote = await fetchPost(item.source_url);
    if (remote === null) {
      return { sync_state: 'gone', error: 'deleted at Micro.blog — not recreating it' };
    }
    if (sourceMoved(item, remote)) {
      return {
        sync_state: 'conflict',
        error: 'Micro.blog changed since the last scan — nothing was written; Keep mine or Take theirs in the inspector',
      };
    }
    categories = remote.tags ?? [];
  } catch (err) {
    return {
      sync_state: 'failed',
      error: `could not read the post first — your edit is kept (${(err as Error).message})`,
      unread: true,
    };
  }

  const replace: Record<string, unknown[]> = { content: [String(item.body ?? '')] };
  if (item.title) replace.name = [item.title];
  if (categories.length) replace.category = [...categories];

  try {
    const res = await fetch(MICROPUB, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${requireToken()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'update', url: item.source_url, replace }),
      signal: AbortSignal.timeout(30_000),
    });

    if (!res.ok) {
      const detail = (await res.text()).slice(0, 300);
      return { sync_state: 'failed', error: `${res.status} ${res.statusText} ${detail}` };
    }
    return { sync_state: 'synced' };
  } catch (err) {
    // The local edit stands; only the sync state records the failure.
    return { sync_state: 'failed', error: (err as Error).message };
  }
}

/**
 * Make a new post through Micropub: a share's blog post announcing an issue
 * (docs/share-plan.md). The one thing WT Builder creates on the blog; every
 * other write is an update of a post Jamie made. Answers the new post's URL,
 * from the Location header micro.blog sends with its 201 or 202. A response
 * without one is a failure, since the URL is what keeps the post out of the
 * next sweep.
 */
export async function createPost(post: { title?: string; content: string; category: string[] }): Promise<string> {
  const properties: Record<string, unknown[]> = { content: [post.content], category: post.category };
  if (post.title?.trim()) properties.name = [post.title.trim()];
  const res = await fetch(MICROPUB, {
    method: 'POST',
    headers: { Authorization: `Bearer ${requireToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: ['h-entry'], properties }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 300);
    throw new Error(`Micro.blog refused the post: ${res.status} ${res.statusText} ${detail}`.trim());
  }
  const location = res.headers.get('location');
  if (!location) throw new Error(`Micro.blog answered ${res.status} without the new post's URL`);
  return location;
}

/**
 * The post an earlier try at `createPost` made, when there is one: the same
 * title and words, published since `since`, at none of the `taken` URLs. A
 * read that fails throws, so a post is never made while unsure.
 */
export async function findPost(
  post: { title?: string; content: string }, since: string, taken: string[] = [],
): Promise<string | undefined> {
  const has = new Set(taken.map(sameAddress));
  const from = Date.parse(since) - 60_000;
  for (const item of await fetchSource()) {
    const p = item.properties ?? {};
    const url = first(p.url);
    if (!url || isUnpublished(item) || has.has(sameAddress(url)) || !(Date.parse(first(p.published)) >= from)) continue;
    if (norm(first(p.name)) === norm(post.title) && norm(first(p.content)) === norm(post.content)) return url;
  }
  return undefined;
}

/** A post URL compared as an address: no scheme, no trailing slash, any case of host. */
export function sameAddress(url: string): string {
  return url.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
}

/** Presence check for the health route; never returns the token. */
export function isConfigured(): boolean {
  return Boolean(credentials.microblogToken);
}
