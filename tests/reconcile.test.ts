/**
 * The read side of the mirror: Pinboard and Micro.blog are the CMS, and edits
 * or deletions made there must flow into the issue — legibly, never silently.
 */

import { describe, expect, it } from 'vitest';

import type { Item } from '../src/shared/types.ts';
import { keepMine, reconcileItem, sourceMoved, takeTheirs, type RemoteFields } from '../src/server/reconcile.ts';
import { updateItem } from '../src/server/issue.ts';
import { createIssue, takeTheirs as takeTheirsIn } from '../src/server/issue.ts';

function pinboardItem(over: Partial<Item> = {}): Item {
  return {
    type: 'pinboard_link',
    authorship: 'syndicated',
    source: 'Pinboard',
    channels: { website: true, email: true, audio: true },
    source_id: 'hash-1',
    source_url: 'https://example.com/a',
    title: 'A Title',
    commentary: 'The extended text.',
    tags: ['tools'],
    sync_state: 'synced',
    source_snapshot: { title: 'A Title', commentary: 'The extended text.', tags: ['tools'] },
    source_flags: { toread: 'yes', shared: 'no' },
    ...over,
  };
}

function remote(over: Partial<RemoteFields> = {}): RemoteFields {
  return {
    title: 'A Title',
    commentary: 'The extended text.',
    tags: ['tools'],
    flags: { toread: 'yes', shared: 'no' },
    ...over,
  };
}

describe('reconcileItem — Pinboard is the CMS', () => {
  it('adopts a source-side edit when the local copy is untouched', () => {
    const item = pinboardItem();
    const outcome = reconcileItem(item, remote({ commentary: 'Rewritten on Pinboard.' }));
    expect(outcome).toBe('refreshed');
    expect(item.commentary).toBe('Rewritten on Pinboard.');
    expect(item.source_snapshot!.commentary).toBe('Rewritten on Pinboard.');
    expect(item.sync_state).toBe('synced');
  });

  it('leaves a pending local edit alone when the source has not moved', () => {
    const item = pinboardItem({ commentary: 'Edited here.', sync_state: 'local' });
    const outcome = reconcileItem(item, remote());
    expect(outcome).toBe('unchanged');
    expect(item.commentary).toBe('Edited here.');
    expect(item.sync_state).toBe('local');
  });

  it('treats identical edits on both sides as converged, not conflicting', () => {
    const item = pinboardItem({ commentary: 'Same words.', sync_state: 'local' });
    const outcome = reconcileItem(item, remote({ commentary: 'Same words.' }));
    expect(outcome).toBe('refreshed');
    expect(item.sync_state).toBe('synced');
    expect(item.source_snapshot!.commentary).toBe('Same words.');
  });

  it('marks a two-sided divergence as conflict and keeps the local copy', () => {
    const item = pinboardItem({ commentary: 'Edited here.' });
    const outcome = reconcileItem(item, remote({ commentary: 'Edited there.' }));
    expect(outcome).toBe('conflict');
    expect(item.commentary).toBe('Edited here.');
    expect(item.sync_state).toBe('conflict');
    expect(item.sync_error).toContain('commentary');
  });

  it('marks a deleted bookmark gone and keeps the local copy', () => {
    const item = pinboardItem();
    const outcome = reconcileItem(item, null);
    expect(outcome).toBe('gone');
    expect(item.sync_state).toBe('gone');
    expect(item.commentary).toBe('The extended text.');
  });

  it('clears gone when the bookmark reappears', () => {
    const item = pinboardItem({ sync_state: 'gone', sync_error: 'deleted at Pinboard' });
    const outcome = reconcileItem(item, remote());
    expect(outcome).toBe('unchanged');
    expect(item.sync_state).toBe('synced');
    expect(item.sync_error).toBeUndefined();
  });

  it('refreshes source_flags so write-back replays what is true now', () => {
    // The replace=yes trap: stale flags silently publish a private bookmark.
    const item = pinboardItem();
    reconcileItem(item, remote({ flags: { toread: 'no', shared: 'yes' } }));
    expect(item.source_flags).toEqual({ toread: 'no', shared: 'yes' });
  });

  it('adopts commentary written on Pinboard into a needs_commentary item', () => {
    const item = pinboardItem({
      commentary: '',
      sync_state: 'needs_commentary',
      source_snapshot: { title: 'A Title', commentary: '', tags: ['tools'] },
    });
    const outcome = reconcileItem(item, remote({ commentary: 'Written in the CMS.' }));
    expect(outcome).toBe('refreshed');
    expect(item.commentary).toBe('Written in the CMS.');
    expect(item.sync_state).toBe('synced');
  });

  it('adopting one field never clears another field’s pending write-back', () => {
    const item = pinboardItem({ commentary: 'Edited here.', sync_state: 'local' });
    const outcome = reconcileItem(item, remote({ tags: ['tools', 'ai'] }));
    expect(outcome).toBe('refreshed');
    expect(item.tags).toEqual(['tools', 'ai']);
    expect(item.sync_state).toBe('local'); // commentary still owes a write
  });
});

describe('reconcileItem — Micro.blog posts', () => {
  function journalItem(over: Partial<Item> = {}): Item {
    return {
      type: 'journal_post',
      authorship: 'syndicated',
      source: 'Micro.blog',
      channels: { website: true, email: true, audio: true },
      source_id: 'mb-1',
      source_url: 'https://www.thingelstad.com/p.html',
      body: 'The post.',
      sync_state: 'synced',
      source_snapshot: { body: 'The post.', title: '' },
      ...over,
    };
  }

  it('adopts a blog-side edit into an untouched journal item', () => {
    const item = journalItem();
    const outcome = reconcileItem(item, { title: '', body: 'The post, revised.' });
    expect(outcome).toBe('refreshed');
    expect(item.body).toBe('The post, revised.');
    expect(item.sync_state).toBe('synced');
  });

  // Micro.blog stores a bare URL as a link that names it (WT356, 2026-12-05):
  // that is not an edit at the blog, and must not read as one.
  it('takes Micro.blog\u2019s autolink of a bare URL for the URL itself', () => {
    const VIDEO = 'https://www.youtube.com/watch?v=ZWXcCeQ6DfU';
    const written = journalItem({ body: `Look.\n\n${VIDEO}`, source_snapshot: { body: `Look.\n\n${VIDEO}`, title: '' } });
    const stored = { title: '', body: `Look.\n\n[www.youtube.com/watch](${VIDEO})` };
    expect(sourceMoved(written, stored)).toBe(false);
    expect(reconcileItem(written, stored)).toBe('unchanged');
    expect(written.sync_state).toBe('synced');
    // And the other way round: a base Keep mine took from the blog.
    const kept = journalItem({ body: `Look.\n\n${VIDEO}`, source_snapshot: { body: stored.body, title: '' } });
    expect(sourceMoved(kept, { title: '', body: `Look.\n\n${VIDEO}` })).toBe(false);
  });

  it('still sees a link with Jamie\u2019s words, or a real edit, as a change', () => {
    const VIDEO = 'https://www.youtube.com/watch?v=ZWXcCeQ6DfU';
    const item = journalItem({ body: VIDEO, source_snapshot: { body: VIDEO, title: '' } });
    expect(sourceMoved(item, { title: '', body: `[youtube](${VIDEO})` })).toBe(true);
    expect(sourceMoved(item, { title: '', body: `[the trailer](${VIDEO})` })).toBe(true);
    expect(sourceMoved(item, { title: '', body: `${VIDEO}\n\nMore.` })).toBe(true);
  });

  it('marks a deleted post gone', () => {
    const item = journalItem();
    expect(reconcileItem(item, null)).toBe('gone');
    expect(item.sync_state).toBe('gone');
  });

  // Forked, the post and the newsletter's copy go their own ways: a blog
  // edit is not adopted, both-sides edits are no conflict, and a deletion
  // at the blog does not drop the newsletter's copy (Jamie, 2026-10-10).
  it('leaves a forked post alone: no adoption, no conflict, no gone', () => {
    const item = journalItem({ body: 'The short version.', sync_state: 'forked' });
    expect(reconcileItem(item, { title: '', body: 'The post, revised.' })).toBe('unchanged');
    expect(reconcileItem(item, null)).toBe('unchanged');
    expect(item.body).toBe('The short version.');
    expect(item.sync_state).toBe('forked');
    expect(item.source_snapshot?.body).toBe('The post.');
  });

  it('an edit to a forked post queues no write-back', () => {
    const doc = createIssue({ number: 999, publication_date: '2026-10-10' });
    doc.items['p'] = journalItem({ sync_state: 'forked' });
    const next = updateItem(doc, 'p', { body: 'Cut down.', title: 'Shorter' });
    expect(next.items['p']!.sync_state).toBe('forked');
  });

  it('ignores sources it does not mirror', () => {
    const item = journalItem({ source: 'direct', authorship: 'Jamie' });
    expect(reconcileItem(item, null)).toBe('unchanged');
    expect(item.sync_state).toBe('synced');
  });
});

describe('sourceMoved — the write-back’s compare-and-set', () => {
  it('a remote matching the snapshot has not moved, whatever the local edit', () => {
    const item = pinboardItem({ commentary: 'Edited here.' });
    expect(sourceMoved(item, remote())).toBe(false);
  });

  it('a remote that left the snapshot behind has moved', () => {
    const item = pinboardItem();
    expect(sourceMoved(item, remote({ commentary: 'Rewritten on Pinboard.' }))).toBe(true);
    expect(sourceMoved(item, remote({ tags: ['tools', 'ai'] }))).toBe(true);
  });

  it('a remote already holding this item\'s words has not moved: an earlier write landed', () => {
    const item = pinboardItem({ commentary: 'Edited here.' });
    expect(sourceMoved(item, remote({ commentary: 'Edited here.' }))).toBe(false);
    expect(sourceMoved(item, remote({ commentary: 'Edited here.', title: 'Retitled there' }))).toBe(true);
  });

  it('never moves for sources the mirror does not own', () => {
    const item = pinboardItem({ source: 'direct' });
    expect(sourceMoved(item, remote({ commentary: 'anything' }))).toBe(false);
  });
});

describe('gone items cannot queue a write-back', () => {
  it('editing a gone item stays local instead of flipping to syncing', () => {
    const doc = createIssue({ number: 999, publication_date: '2026-09-05' });
    doc.items['link-1'] = pinboardItem({ sync_state: 'gone' });
    const next = updateItem(doc, 'link-1', { commentary: 'Edited after deletion.' });
    expect(next.items['link-1']!.sync_state).toBe('gone');
  });
});

describe('the way out of conflict', () => {
  const conflicted = () => pinboardItem({
    commentary: 'Mine.', sync_state: 'conflict', sync_error: 'edited both here and at Pinboard (commentary)',
  });

  it('Keep mine: the source as it is now becomes the base, so the compare-and-set passes', () => {
    const item = conflicted();
    const now = remote({ commentary: 'Theirs.', flags: { toread: 'no', shared: 'no' } });
    expect(sourceMoved(item, now)).toBe(true);
    keepMine(item, now);
    expect(sourceMoved(item, now)).toBe(false);
    expect(item.commentary).toBe('Mine.');
    expect(item.sync_state).toBe('syncing');
    expect(item.sync_error).toBeUndefined();
    expect(item.source_flags).toEqual({ toread: 'no', shared: 'no' });
  });

  it("Take theirs: the source's fields replace the copy and become the base", () => {
    const item = conflicted();
    takeTheirs(item, remote({ commentary: 'Theirs.', tags: ['tools', '_brief'] }));
    expect(item.commentary).toBe('Theirs.');
    expect(item.tags).toEqual(['tools', '_brief']);
    expect(item.source_snapshot).toEqual({ title: 'A Title', commentary: 'Theirs.', tags: ['tools', '_brief'] });
    expect(item.sync_state).toBe('synced');
    expect(item.sync_error).toBeUndefined();
  });

  it('Take theirs leaves an untitled post untitled', () => {
    const item: Item = {
      type: 'journal_post', authorship: 'syndicated', source: 'Micro.blog',
      channels: { website: true, email: true, audio: true }, source_url: 'https://www.thingelstad.com/p.html',
      body: 'Mine.', sync_state: 'conflict', source_snapshot: { title: '', body: 'Base.' },
    };
    takeTheirs(item, { title: '', body: 'Theirs.' });
    expect(item.body).toBe('Theirs.');
    expect('title' in item).toBe(false);
  });

  it('Take theirs follows a section tag that came with it', () => {
    const doc = createIssue({ number: 999, publication_date: '2026-09-05' });
    doc.items['link-1'] = conflicted();
    doc.nodes.find((n) => n.id === 'notable')!.items.push('link-1');
    const next = takeTheirsIn(doc, 'link-1', remote({ commentary: 'Theirs.', tags: ['_brief'] }));
    expect(next.nodes.find((n) => n.id === 'briefly')!.items).toContain('link-1');
    expect(next.nodes.find((n) => n.id === 'notable')!.items).not.toContain('link-1');
  });
});
