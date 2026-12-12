/** Editorial anchoring and annotation. No network. */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { IssueDoc } from '../src/shared/types.ts';
import { renderAnnotated } from '../src/shared/render/annotate.ts';
import {
  ECHOES_CALENDAR_LABEL, ECHOES_MAX_ANCHORS, draft, echoGrounding, echoesCalendarAnchor,
  echoesCalendarRetrieval, echoesRetrieval, normalizeUrl, passageContext, placeAlts,
  assembleReview, campaignFacts, candidateCount, echoesAnchors, issueExcerpt,
  poolEchoPassages, previousReadContext, pruneStale, settleJudgement,
  type AnchoredPassages, type Note, type Review,
} from '../src/server/editorial.ts';

const doc = JSON.parse(
  readFileSync(fileURLToPath(new URL('../fixtures/representative-issue.json', import.meta.url)), 'utf8'),
) as IssueDoc;

describe('annotating the edition for review', () => {
  it('marks every rendered item with its id', () => {
    const out = renderAnnotated(doc);
    expect(out).toContain('<!--item:intro-1-->');
    expect(out).toContain('<!--item:journal-concert-->');
    expect(out).toContain('<!--item:echo-building-->');
  });

  it('omits items that are in no edition', () => {
    expect(renderAnnotated(doc)).not.toContain('<!--item:journal-excluded-->');
  });

  it('reads as the rendered edition, not the item tree', () => {
    const out = renderAnnotated(doc);
    expect(out).toContain('## Notable');
    expect(out).toContain('Fabulous show by The New Standards');
    expect(out).not.toContain('"channels"');
  });
});

describe('note anchoring', () => {
  const note = (over: Partial<Note>): Note => ({
    kind: 'PROOF', item_id: 'journal-concert', text: 'Doubled word.', ...over,
  });

  it('keeps a PROOF note whose substring is still present', () => {
    const kept = pruneStale(doc, [note({ was: 'The New Standards', now: 'the New Standards' })]);
    expect(kept).toHaveLength(1);
  });

  it('drops a PROOF note whose substring is gone — the edit already happened', () => {
    const kept = pruneStale(doc, [note({ was: 'the The New Standards', now: 'The New Standards' })]);
    expect(kept).toHaveLength(0);
  });

  it('keeps a PROOF note on a photo\'s caption, alt and place, and on an echo\'s Ask question', () => {
    const kept = pruneStale(doc, [
      note({ item_id: 'photo-1', was: 'sun coming down', now: 'sun going down' }),
      note({ item_id: 'photo-1', was: 'silhouetted tree line', now: 'silhouetted treeline' }),
      note({ item_id: 'photo-1', was: 'Cannon Lake, Warsaw', now: 'Cannon Lake in Warsaw' }),
      note({ item_id: 'echo-building', was: 'thinking about building', now: 'thinking on building' }),
    ]);
    expect(kept).toHaveLength(4);
  });

  it('keeps a PROOF note on the member thank-you', () => {
    const d = structuredClone(doc);
    d.items['membership-1']!.member_thanks = 'Thank you for giving thorugh the newsletter.';
    expect(pruneStale(d, [note({ item_id: 'membership-1', was: 'thorugh', now: 'through' })])).toHaveLength(1);
  });

  it('keeps a whole-issue note, which anchors to nothing', () => {
    const kept = pruneStale(doc, [note({ kind: 'LENGTH', item_id: null, was: undefined })]);
    expect(kept).toHaveLength(1);
  });

  it('drops a note pointing at an item that no longer exists', () => {
    expect(pruneStale(doc, [note({ item_id: 'deleted-item' })])).toHaveLength(0);
  });

  it('keeps a judgement note without a substring', () => {
    expect(pruneStale(doc, [note({ kind: 'BALANCE', was: undefined })])).toHaveLength(1);
  });
});

describe('candidate counts', () => {
  it('offers three where the choice is a voice', () => {
    expect(candidateCount('membership')).toBe(3);
    expect(candidateCount('haiku')).toBe(3);
    // Echoes no longer picks one of N candidates: the wand offers up to five
    // units and Jamie composes the section from any subset (composeEchoes).
  });

  it('offers two for link commentary, where the want is a nudge', () => {
    expect(candidateCount('pinboard_link')).toBe(2);
  });
});

describe('assembling a review from whichever passes ran', () => {
  const proofNote: Note = {
    kind: 'PROOF', item_id: 'intro-1', text: 'Doubled word.',
    was: 'Welcome back', now: 'Welcome',
  };
  const judgementNote: Note = { kind: 'LENGTH', item_id: null, text: 'Short this week.' };
  const previous: Review = {
    summary: 'Old judgement. Old proof.',
    notes: [
      { ...proofNote, text: 'Old proof note.' },
      { ...judgementNote, text: 'Old judgement note.' },
    ],
    at: '2026-08-27T00:00:00Z',
    passes: { proof: true, judgement: true },
    summaries: { proof: 'Old proof.', judgement: 'Old judgement.' },
  };

  it('a pass that ran replaces its kinds wholesale', () => {
    const r = assembleReview({
      doc,
      proof: { summary: 'One error.', notes: [proofNote] },
      judgement: { summary: 'Reads well.', notes: [judgementNote] },
      previous,
    });
    expect(r.notes.map((n) => n.text)).toEqual(['Doubled word.', 'Short this week.']);
    expect(r.passes).toEqual({ proof: true, judgement: true });
  });

  it('a pass that did not run keeps its previous notes — they are not lost', () => {
    // The failure this pins: a proof-only re-run used to wipe the judgement
    // notes, because the route replaced the whole review.
    const r = assembleReview({
      doc,
      proof: { summary: 'Clean.', notes: [] },
      judgement: null,
      previous,
    });
    expect(r.notes.map((n) => n.text)).toEqual(['Old judgement note.']);
    expect(r.passes).toEqual({ proof: true, judgement: false });
    expect(r.summaries?.judgement).toBe('Old judgement.');
    expect(r.summary).toContain('Old judgement.');
    expect(r.summary).toContain('Clean.');
  });

  it('carried notes are still pruned against the current document', () => {
    const r = assembleReview({
      doc,
      proof: null,
      judgement: { summary: 'Fine.', notes: [judgementNote] },
      previous: {
        ...previous,
        notes: [{ ...proofNote, was: 'text that is no longer anywhere' }],
      },
    });
    // The carried proof note anchors to a substring that is gone, so it drops.
    expect(r.notes.filter((n) => n.kind === 'PROOF')).toHaveLength(0);
  });

  it('with no previous review a skipped pass simply contributes nothing', () => {
    const r = assembleReview({
      doc,
      proof: { summary: 'Clean.', notes: [] },
      judgement: null,
    });
    expect(r.notes).toEqual([]);
    expect(r.summary).toBe('Clean.');
  });
});

describe('membership campaign facts', () => {
  // Shaped like apps/site/_data/support.json in the website repo — the same
  // file /members/ renders from.
  const support = {
    yearly_price: 48,
    current: {
      nonprofit: 'Signal',
      description: 'Signal is the gold standard for private communication.',
      year: 2026,
      year_label: 'Ninth Year',
    },
    past: [
      { nonprofit: 'Electronic Frontier Foundation', year: 2025, amount_raised: 1164.92 },
      { nonprofit: 'Creative Commons', year: 2024, amount_raised: 623.87 },
    ],
  };

  it('carries the program, not a paywall pitch', () => {
    const facts = campaignFacts(support);
    expect(facts).toContain('Signal');
    expect(facts).toContain('Ninth Year');
    expect(facts).toContain('A year of Supporting Membership is $48, recurring.');
    // The section's one offer is the year: the facts never hand the model
    // the one-time gift its prompt forbids (persona review, 2026-11-03).
    expect(facts).not.toMatch(/one-time|gift of any amount|monthly/i);
    expect(facts).toContain('100% of membership fees go to the nonprofit');
    expect(facts).toContain('free for everyone');
    expect(facts).toContain('$1788.79 raised so far');
  });

  it('lists member benefits apart from what every subscriber has', () => {
    const facts = campaignFacts({
      ...support,
      benefits: [
        { for: 'everyone', name: 'Release Notes', line: 'A journal that comes to you.' },
        { for: 'members', name: 'Thingy, upgraded', line: 'Claude Opus answers.' },
        { for: 'members', name: 'No line' },
      ],
    });
    const [members, everyone] = facts.split('Free for every subscriber');
    expect(members).toContain('the fees pay for none of them');
    expect(members).toContain('- Thingy, upgraded: Claude Opus answers.');
    expect(members).not.toContain('Release Notes');
    expect(members).not.toContain('No line');
    expect(everyone).toContain('never a member benefit');
    expect(everyone).toContain('- Release Notes: A journal that comes to you.');
  });

  it('names no benefits when the list is absent', () => {
    expect(campaignFacts(support)).not.toContain('benefit');
  });

  it('degrades to the evergreen frame when fields are missing', () => {
    const facts = campaignFacts({});
    expect(facts).toContain('100% of membership fees');
    expect(facts).not.toContain('undefined');
    expect(facts).not.toContain('$NaN');
  });
});

describe('the Echoes retrieval anchors', () => {
  it('gives promoted posts and Notable links their own queries', () => {
    const anchors = echoesAnchors(doc);
    const labels = anchors.map((a) => a.label);
    expect(labels).toContain('Minnesota Technology Council');
    expect(labels).toContain('Create Your Own Currency With Flipcash');
    expect(anchors.length).toBeLessThanOrEqual(ECHOES_MAX_ANCHORS);
  });

  it('leaves out a Journal post the window dropped', () => {
    const d = structuredClone(doc);
    const journal = d.nodes.find((n) => n.type === 'journal')!;
    const id = journal.items[0]!;
    d.items[id]!.published_at = '2026-04-01T09:00:00-05:00';
    const opening = String(d.items[id]!.body).trim().slice(0, 20);
    const before = echoesAnchors(doc).find((a) => a.label === 'The week itself')!.query;
    const after = echoesAnchors(d).find((a) => a.label === 'The week itself')!.query;
    expect(before).toContain(opening);
    expect(after).not.toContain(opening);
  });

  it('pools the intro, Currently, photo, and Journal into one week anchor', () => {
    const anchors = echoesAnchors(doc);
    const week = anchors.find((a) => a.label === 'The week itself');
    expect(week).toBeDefined();
    // Ordinary Journal moments seed the week anchor, not their own.
    expect(week!.query).toContain('The New Standards');
    expect(anchors.filter((a) => a.query.includes('The New Standards'))).toHaveLength(1);
  });

  it('excludes Echoes itself, Briefly one-liners, and hidden items', () => {
    const d = structuredClone(doc);
    d.items['echo-building']!.body = 'ECHOES-SENTINEL should not seed its own retrieval';
    d.items['briefly-forge']!.commentary = 'BRIEFLY-SENTINEL too thin to anchor';
    d.items['journal-excluded']!.body = 'HIDDEN-SENTINEL is in no edition';
    const all = echoesAnchors(d).map((a) => a.query).join('\n');
    expect(all).not.toContain('ECHOES-SENTINEL');
    expect(all).not.toContain('BRIEFLY-SENTINEL');
    expect(all).not.toContain('HIDDEN-SENTINEL');
  });
});

describe('pooling the retrieved passages', () => {
  const passage = (issue: number | undefined, date: string, url: string) => ({
    issue_number: issue, publish_date: date, url, text: `about ${url}`,
  });

  it('drops the current issue and its two predecessors', () => {
    const anchored: AnchoredPassages[] = [{
      label: 'A',
      passages: [
        passage(350, '2026-05-23', 'u350'),
        passage(349, '2026-05-16', 'u349'),
        passage(348, '2026-05-09', 'u348'),
        passage(261, '2023-09-16', 'u261'),
      ],
    }];
    const pooled = poolEchoPassages(anchored, 350, '2026-05-23');
    expect(pooled[0]!.passages.map((p) => p.url)).toEqual(['u261']);
  });

  it('ranks deep archive ahead of the last six months, and undated passages last', () => {
    const anchored: AnchoredPassages[] = [{
      label: 'A',
      passages: [
        passage(undefined, '', 'undated'),
        passage(337, '2026-01-18', 'recent'),
        passage(196, '2021-09-18', 'deep'),
      ],
    }];
    const urls = poolEchoPassages(anchored, 350, '2026-05-23')[0]!.passages.map((p) => p.url);
    // An undated passage cannot be aged; it is never an echo's first choice.
    expect(urls).toEqual(['deep', 'recent', 'undated']);
  });

  it('drops a blog post or episode this issue and the two before it already carry', () => {
    const blog = (date: string, url: string, also?: number[]) => ({
      source_kind: 'blog', publish_date: date, url, text: `about ${url}`, also_in_issues: also,
    });
    const anchored: AnchoredPassages[] = [{
      label: 'A',
      passages: [
        // This week's post: the Journal republishes it.
        blog('2026-05-21', 'this-week'),
        { source_kind: 'podcast', episode_number: 9, publish_date: '2026-05-10', url: 'episode', text: 'said' },
        // Carried by last week's issue, whatever its date.
        blog('2026-04-02', 'in-349', [349]),
        blog('2026-03-01', 'older', [340]),
        blog('2019-06-01', 'deep'),
      ],
    }];
    const urls = poolEchoPassages(anchored, 350, '2026-05-23')[0]!.passages.map((p) => p.url);
    expect(urls).toEqual(['deep', 'older']);
  });

  it('keeps a url once across anchors and caps each anchor', () => {
    const many = Array.from({ length: 9 }, (_, i) => passage(200 + i, '2022-01-01', `u${i}`));
    const anchored: AnchoredPassages[] = [
      { label: 'A', passages: many },
      { label: 'B', passages: [passage(204, '2022-01-01', 'u4')] },
      { label: 'C', passages: [] },
    ];
    const pooled = poolEchoPassages(anchored, 350, '2026-05-23');
    expect(pooled.map((a) => a.label)).toEqual(['A']);
    expect(pooled[0]!.passages).toHaveLength(4);
  });

  it('pools the calendar anchor last, keeps at most two, and leaves a shared passage with its topic', () => {
    const past = Array.from({ length: 6 }, (_, i) => passage(100 + i, `20${18 + i}-05-2${i}`, `past${i}`));
    const anchored: AnchoredPassages[] = [
      // Asked first, pooled last: a hint never takes a passage from a topic.
      { label: ECHOES_CALENDAR_LABEL, calendar: true, passages: [passage(204, '2022-01-01', 'u4'), ...past] },
      { label: 'A', passages: [passage(204, '2022-01-01', 'u4'), passage(205, '2022-01-08', 'u5')] },
    ];
    const pooled = poolEchoPassages(anchored, 350, '2026-05-23');
    expect(pooled.map((a) => a.label)).toEqual(['A', ECHOES_CALENDAR_LABEL]);
    expect(pooled[0]).toEqual({ label: 'A', passages: [passage(204, '2022-01-01', 'u4'), passage(205, '2022-01-08', 'u5')] });
    expect(pooled[1]!.calendar).toBe(true);
    expect(pooled[1]!.passages.map((p) => p.url)).toEqual(['past0', 'past1']);
  });

  it('the calendar anchor obeys the same exclusions as every anchor', () => {
    const anchored: AnchoredPassages[] = [
      { label: ECHOES_CALENDAR_LABEL, calendar: true, passages: [
        passage(349, '2025-05-17', 'u349'),
        { source_kind: 'blog', publish_date: '2026-05-21', url: 'this-week', text: 'this week' },
        passage(297, '2025-05-24', 'u297'),
      ] },
    ];
    expect(poolEchoPassages(anchored, 350, '2026-05-23')[0]!.passages.map((p) => p.url)).toEqual(['u297']);
  });
});

describe('asking the Librarian for Echoes', () => {
  it('asks the whole archive, without the site pages or the last three issues', () => {
    expect(echoesRetrieval(352)).toEqual({
      scope: 'all',
      filters: { excludeSourceKinds: ['site_page', 'faq'], excludeIssues: [352, 351, 350] },
    });
  });

  it('asks the calendar anchor for the same archive, this week in earlier years (4.12)', () => {
    expect(echoesCalendarRetrieval(352, '2026-10-03')).toEqual({
      scope: 'all',
      filters: {
        excludeSourceKinds: ['site_page', 'faq'],
        excludeIssues: [352, 351, 350],
        calendar: { date: '2026-10-03', window_days: 7 },
      },
    });
  });

  it('the calendar anchor asks with the issue\'s own words, never Thingy\'s or a held-out item\'s', () => {
    const anchor = echoesCalendarAnchor(doc)!;
    expect(anchor.label).toBe(ECHOES_CALENDAR_LABEL);
    expect(anchor.query).toContain('Assembled item by item');
    expect(anchor.query).toContain('The New Standards');
    expect(anchor.query).not.toContain('Supporting Membership dollar goes to Signal');
    expect(anchor.query).not.toContain('A post Jamie has intentionally removed from this issue.');
    expect(anchor.query.length).toBeLessThanOrEqual(1000);
  });

  it('an issue with next to no words asks no calendar question', () => {
    const empty = structuredClone(doc);
    empty.issue.dek = '';
    for (const item of Object.values(empty.items)) item.channels = { website: false, email: false, audio: false };
    expect(echoesCalendarAnchor(empty)).toBeNull();
  });

  it('heads the calendar passages as a hint, after the topical ones', () => {
    const context = passageContext([
      { label: 'The boat', passages: [{ issue_number: 221, label: 'WT221', url: 'https://weekly.thingelstad.com/archive/221/', text: 'The boat went in.' }] },
      { label: ECHOES_CALENDAR_LABEL, calendar: true, passages: [{ issue_number: 297, label: 'WT297', url: 'https://weekly.thingelstad.com/archive/297/', text: 'State fair week.' }] },
    ]);
    expect(context).toContain('From this issue — The boat:');
    expect(context).toContain('This week in past years — a light hint');
    expect(context.indexOf('The boat went in.')).toBeLessThan(context.indexOf('State fair week.'));
  });

  it('heads each passage with the label to cite it by', () => {
    const context = passageContext([{ label: 'The boat', passages: [
      { issue_number: 221, source_kind: 'weekly_thing', label: 'WT221', subject: 'WT221 — Boat Day', publish_date: '2023-05-20T12:00:00Z',
        section: 'Journal', url: 'https://weekly.thingelstad.com/archive/221/', text: 'The boat went in.' },
      { source_kind: 'blog', label: 'Owning the Rails', subject: 'Owning the Rails', publish_date: '2024-05-01',
        also_in_issues: [260], url: 'https://www.thingelstad.com/2024/05/01/owning-the-rails.html', text: 'A post of his.' },
      { source_kind: 'podcast', label: 'AT3', subject: 'On boats', episode_number: 3, publish_date: '2025-10-19',
        url: 'https://another.thingelstad.com/2025/10/19/on-boats.html', text: 'Said aloud.' },
    ] }]);
    expect(context).toContain('[WT221 · WT221 — Boat Day · 2023-05-20 · Journal] https://weekly.thingelstad.com/archive/221/');
    expect(context).toContain('[Owning the Rails · blog post · 2024-05-01 · also in WT260] https://www.thingelstad.com/2024/05/01/owning-the-rails.html');
    expect(context).toContain('[AT3 · Another Thing episode · On boats · 2025-10-19] https://another.thingelstad.com/2025/10/19/on-boats.html');
  });

  it('dates a passage by its Central day, never the UTC slice', () => {
    // WT35 went out Saturday evening, January 6, 2018 — already the 7th in UTC.
    const context = passageContext([{ label: 'Lava lamps', passages: [
      { issue_number: 35, label: 'WT35', publish_date: '2018-01-07T01:28:21Z', url: 'https://weekly.thingelstad.com/archive/35/', text: 'Encryption lava lamps.' },
    ] }]);
    expect(context).toContain('[WT35 · 2018-01-06]');
  });
});

describe('echo citation grounding', () => {
  // A hand-built retrieval: two issues and a blog post, as the Librarian
  // returns them (the URL shapes vary; the check must not care).
  const anchored: AnchoredPassages[] = [
    { label: 'Boat Day', passages: [
      { issue_number: 221, url: 'https://weekly.thingelstad.com/archive/221/#journal', text: 'The boat went in.' },
      { issue_number: 180, url: 'http://www.weekly.thingelstad.com/archive/180', text: 'Lake season.' },
    ] },
    { label: 'Owning the rails', passages: [
      { source_kind: 'blog', url: 'https://www.thingelstad.com/2024/05/01/owning-the-rails/', also_in_issues: [260], text: 'A post of his.' },
      { source_kind: 'podcast', label: 'AT3', episode_number: 3, url: 'https://another.thingelstad.com/2025/10/19/on-boats.html', text: 'Said aloud.' },
    ] },
  ];
  const echo = (text: string, refs: { issue?: number; url: string; kind?: 'issue' | 'blog' }[]) => ({
    text, archive_references: refs.map((r) => ({ kind: r.kind ?? 'issue' as const, ...r })), ask: 'Why the boat?',
  });

  it('normalizes scheme, www, trailing slash, and fragment', () => {
    expect(normalizeUrl('https://www.Weekly.Thingelstad.com/archive/221/#notable'))
      .toBe(normalizeUrl('http://weekly.thingelstad.com/archive/221'));
  });

  it('passes an echo whose every citation traces to a passage', () => {
    const e = echo(
      'The boat went in, as in [WT221](https://weekly.thingelstad.com/archive/221/) and [WT180](https://weekly.thingelstad.com/archive/180/).',
      [{ issue: 221, url: 'https://weekly.thingelstad.com/archive/221' }, { issue: 180, url: 'https://weekly.thingelstad.com/archive/180/' }],
    );
    expect(echoGrounding(e, anchored).flags).toEqual([]);
  });

  it('flags an issue number the archive never returned, in the text and in the references', () => {
    const e = echo('Recalls [WT199](https://weekly.thingelstad.com/archive/199/).', [{ issue: 199, url: 'https://weekly.thingelstad.com/archive/199/' }]);
    const { flags } = echoGrounding(e, anchored);
    expect(flags).toEqual(['WT199 is not among the passages the archive returned']);
  });

  it('flags a WTn label that links to a different issue', () => {
    const e = echo('Recalls [WT221](https://weekly.thingelstad.com/archive/180/).', [{ issue: 221, url: 'https://weekly.thingelstad.com/archive/180/' }]);
    const { flags } = echoGrounding(e, anchored);
    expect(flags).toContain('WT221 links to /archive/180/');
    expect(flags).toContain('the reference to WT221 links to /archive/180/');
  });

  it('flags a link in the text that is not in the echo\'s own references', () => {
    const e = echo('Recalls [WT221](https://weekly.thingelstad.com/archive/221/) and [WT180](https://weekly.thingelstad.com/archive/180/).', [{ issue: 221, url: 'https://weekly.thingelstad.com/archive/221/' }]);
    expect(echoGrounding(e, anchored).flags)
      .toEqual(["weekly.thingelstad.com/archive/180 is linked in the text but not in this echo's references"]);
  });

  it('checks a blog citation by its URL, and a bare WTn mention by its number', () => {
    const ok = echo('He wrote [Owning the Rails](https://thingelstad.com/2024/05/01/owning-the-rails).', [{ kind: 'blog', url: 'https://thingelstad.com/2024/05/01/owning-the-rails/' }]);
    expect(echoGrounding(ok, anchored).flags).toEqual([]);
    const invented = echo('He wrote [a post](https://thingelstad.com/2019/01/01/invented/), as WT12 did.', [{ kind: 'blog', url: 'https://thingelstad.com/2019/01/01/invented/' }]);
    const flags = echoGrounding(invented, anchored).flags;
    expect(flags).toContain('thingelstad.com/2019/01/01/invented is not among the passages the archive returned');
    expect(flags).toContain('WT12 is not among the passages the archive returned');
  });

  it('a blog post\'s issue counts as retrieved: cite the issue that carried it', () => {
    const e = echo('He wrote it up, and [WT260](https://weekly.thingelstad.com/archive/260/) carried it.', [{ issue: 260, url: 'https://weekly.thingelstad.com/archive/260/' }]);
    expect(echoGrounding(e, anchored).flags).toEqual([]);
  });

  it('checks an episode by its number and its page', () => {
    const podcast = (text: string, url: string) => ({
      text, archive_references: [{ kind: 'podcast' as const, title: 'AT3: On boats', url }], ask: 'What about boats?',
    });
    const url = 'https://another.thingelstad.com/2025/10/19/on-boats.html';
    expect(echoGrounding(podcast(`He said it on [AT3](${url}).`, url), anchored).flags).toEqual([]);
    const wrongPage = 'https://another.thingelstad.com/2025/10/05/how-do-you-start-a.html';
    expect(echoGrounding(podcast(`He said it on [AT3](${wrongPage}).`, wrongPage), anchored).flags)
      .toContain('AT3 links to another.thingelstad.com/2025/10/05/how-do-you-start-a.html, not that episode');
    expect(echoGrounding(podcast(`He said it on AT7 and [AT3](${url}).`, url), anchored).flags)
      .toEqual(['AT7 is not among the passages the archive returned']);
  });

  it('a year-ago issue no passage came from is flagged like any other', () => {
    const e = echo('A year ago, [WT297](https://weekly.thingelstad.com/archive/297/).', [{ issue: 297, url: 'https://weekly.thingelstad.com/archive/297/' }]);
    expect(echoGrounding(e, anchored).flags).toEqual(['WT297 is not among the passages the archive returned']);
  });

  it('a calendar passage counts as retrieved', () => {
    const withCalendar: AnchoredPassages[] = [...anchored, { label: ECHOES_CALENDAR_LABEL, calendar: true, passages: [
      { issue_number: 297, url: 'https://weekly.thingelstad.com/archive/297/', text: 'State fair week.' },
    ] }];
    const e = echo('A year ago, [WT297](https://weekly.thingelstad.com/archive/297/).', [{ issue: 297, url: 'https://weekly.thingelstad.com/archive/297/' }]);
    expect(echoGrounding(e, withCalendar).flags).toEqual([]);
  });
});

describe('placing Journal alts on their pictures', () => {
  const images = [{ src: 'a.jpg' }, { src: 'b.jpg' }, { src: 'c.jpg' }];

  it('places each alt on the picture it names, whatever order they come in', () => {
    expect(placeAlts(images, [
      { picture: 3, alt: 'A dock.' }, { picture: 1, alt: 'A boat.' }, { picture: 2, alt: ' A lake. ' },
    ])).toEqual([
      { src: 'a.jpg', alt: 'A boat.' }, { src: 'b.jpg', alt: 'A lake.' }, { src: 'c.jpg', alt: 'A dock.' },
    ]);
  });

  it('rejects an answer that skips a picture, rather than shifting the rest', () => {
    expect(() => placeAlts(images, [{ picture: 1, alt: 'A boat.' }, { picture: 3, alt: 'A dock.' }]))
      .toThrow('the draft named 2 of 3 pictures, not each once — try again');
  });

  it('rejects a picture named twice, or one that is not there', () => {
    expect(() => placeAlts(images, [{ picture: 1, alt: 'x' }, { picture: 1, alt: 'y' }, { picture: 2, alt: 'z' }])).toThrow('not each once');
    expect(() => placeAlts(images, [{ picture: 1, alt: 'x' }, { picture: 2, alt: 'y' }, { picture: 4, alt: 'z' }])).toThrow('not each once');
    expect(() => placeAlts(images, [{ picture: 1, alt: 'x' }, { picture: 2, alt: 'y' }, { picture: 3, alt: 'z' }, { picture: 3, alt: 'w' }])).toThrow('not each once');
  });

  it('an empty alt offers nothing for that picture', () => {
    expect(placeAlts(images.slice(0, 2), [{ picture: 1, alt: '' }, { picture: 2, alt: 'A lake.' }]))
      .toEqual([{ src: 'b.jpg', alt: 'A lake.' }]);
  });
});

describe('an issue excerpt', () => {
  it('leaves out an item held out of every edition, as the editions do', () => {
    const excerpt = issueExcerpt(doc, 100_000);
    expect(excerpt).not.toContain('A post Jamie has intentionally removed from this issue.');
  });

  it('leaves Thingy\'s own items out of the excerpt', () => {
    const excerpt = issueExcerpt(doc, 100_000);
    expect(excerpt).not.toContain('Supporting Membership dollar goes to Signal');
    expect(excerpt).not.toContain('recalls earlier issues about owning the tools');
    expect(excerpt).toContain('The New Standards');
  });

  it('excerpts an issue as words, not markup', () => {
    const excerpt = issueExcerpt(doc);
    expect(excerpt).toContain('The New Standards');
    expect(excerpt).not.toContain('<img');
    expect(excerpt.length).toBeLessThanOrEqual(2800);
  });
});

describe('the Echoes wands', () => {
  it('the section wand drafts for the Echoes node and refuses any other', async () => {
    await expect(draft({ doc, nodeId: 'currently' })).rejects.toThrow('no Echoes section');
    await expect(draft({ doc, nodeId: 'nope' })).rejects.toThrow('no Echoes section');
  });

  it('an item wand needs an item', async () => {
    await expect(draft({ doc, itemId: 'nope' })).rejects.toThrow('no item nope');
  });
});

describe('the wand is shown only where a draft exists', () => {
  it('every draftable item has a prompt, and every prompted item is draftable', async () => {
    const { DRAFT_PROMPTS } = await import('../src/server/editorial.ts');
    const { DRAFTABLE } = await import('../src/shared/types.ts');
    // photo and journal_post draft alts by vision; an echo redrafts through
    // the 'echoes' prompt. Everything else needs a prompt of its own.
    const special = new Set(['photo', 'journal_post', 'echo']);
    for (const type of DRAFTABLE) {
      if (!special.has(type)) expect(DRAFT_PROMPTS[type], type).toBeTruthy();
    }
    expect(DRAFT_PROMPTS.echoes).toBeTruthy();
    for (const type of Object.keys(DRAFT_PROMPTS)) {
      if (type !== 'echoes') expect(DRAFTABLE.has(type as never), type).toBe(true);
    }
    expect(DRAFTABLE.has('intro')).toBe(false);
  });
});

describe('the Membership prompt (persona, 2026-11-03)', () => {
  it('gives Thingy the host\'s job and his most persuasive register, never a plea', async () => {
    const { DRAFT_PROMPTS } = await import('../src/server/editorial.ts');
    const prompt = DRAFT_PROMPTS.membership!.replace(/\s+/g, ' ');
    expect(prompt).toContain('host of Supporting Membership');
    expect(prompt).toContain('specific about where the money goes');
    expect(prompt).toContain('never that the Weekly Thing needs the money');
    expect(prompt).toMatch(/plea, guilt or pressure/);
  });

  it('takes the price from the facts and offers the year alone, as the facts do', async () => {
    const { DRAFT_PROMPTS } = await import('../src/server/editorial.ts');
    const prompt = DRAFT_PROMPTS.membership!.replace(/\s+/g, ' ');
    expect(prompt).not.toMatch(/\$\d/);
    expect(prompt).toContain('Never mention a one-time gift');
  });
});

describe('the judgement pass answers whether the issue can go (2026-12-12)', () => {
  const rep = (n: number, weight?: 'fix' | 'consider'): Note => ({
    kind: 'REPETITION', item_id: 'intro-1', text: `Said in ${n}.`, archive_ref: n, ...(weight ? { weight } : {}),
  });

  it('keeps one REPETITION note, a fix one first', () => {
    const r = settleJudgement({ summary: '', verdict: 'ready_with_notes', notes: [rep(355, 'consider'), rep(354, 'fix'), rep(350, 'consider')] });
    expect(r.notes.map((n) => n.archive_ref)).toEqual([354]);
  });

  it('weighs an unweighed note as consider', () => {
    const r = settleJudgement({ summary: '', verdict: 'ready_with_notes', notes: [{ kind: 'BALANCE', item_id: null, text: 'Heavy.' }] });
    expect(r.notes[0]!.weight).toBe('consider');
  });

  it('another pass needs a note worth fixing to stand on', () => {
    const r = settleJudgement({ summary: '', verdict: 'another_pass', notes: [rep(355, 'consider')] });
    expect(r.verdict).toBe('ready_with_notes');
    expect(settleJudgement({ summary: '', verdict: 'another_pass', notes: [] }).verdict).toBe('ready');
    expect(settleJudgement({ summary: '', verdict: 'another_pass', notes: [rep(355, 'fix')] }).verdict).toBe('another_pass');
  });

  it('the verdict matches whether there are notes at all', () => {
    expect(settleJudgement({ summary: '', verdict: 'ready', notes: [rep(355, 'consider')] }).verdict).toBe('ready_with_notes');
    expect(settleJudgement({ summary: '', verdict: 'ready_with_notes', notes: [] }).verdict).toBe('ready');
  });

  it('drops a PROOF note the judgement pass should not have made', () => {
    const r = settleJudgement({ summary: '', verdict: 'ready', notes: [{ kind: 'PROOF', item_id: 'intro-1', text: 'x', was: 'a', now: 'b' }] });
    expect(r.notes).toEqual([]);
    expect(r.verdict).toBe('ready');
  });

  it('a review carries the verdict of the pass that gave it, or the last one', () => {
    const ran = assembleReview({ doc, proof: null, judgement: { summary: 'Good.', notes: [], verdict: 'ready' } });
    expect(ran.verdict).toBe('ready');
    const kept = assembleReview({ doc, proof: { summary: 'Clean.', notes: [] }, judgement: null, previous: ran });
    expect(kept.verdict).toBe('ready');
  });
});

describe('the next read is told what became of the last one', () => {
  const itemId = Object.keys(doc.items).find((k) => k.startsWith('intro')) ?? Object.keys(doc.items)[0]!;
  const previous: Review = {
    summary: '',
    verdict: 'ready_with_notes',
    notes: [
      { kind: 'PROOF', item_id: itemId, text: 'Typo.', was: 'x', now: 'y' },
      { kind: 'REPETITION', item_id: itemId, text: 'Said in 355.', archive_ref: 355, weight: 'consider' },
      { kind: 'LENGTH', item_id: null, text: 'Light issue.', weight: 'consider' },
      { kind: 'BALANCE', item_id: 'gone-item', text: 'Thin.', weight: 'consider' },
    ],
    at: '2026-12-12T12:00:00Z',
    passes: { proof: true, judgement: true },
  };

  it('names each judgement note with what the editor did, and leaves proofing out', () => {
    const text = previousReadContext(doc, previous, doc, new Map([[2, 'ignored' as const]]));
    expect(text).toContain('Its verdict was "ready_with_notes"');
    expect(text).not.toContain('Typo.');
    expect(text).toContain('Said in 355. (the editor has seen it and left it as it is)');
    expect(text).toContain('Light issue. (the editor chose to ignore it)');
    expect(text).toContain('Thin. (the item has since been removed)');
  });

  it('says when the item was edited since the read', () => {
    const then = structuredClone(doc);
    const item = then.items[itemId]!;
    item.body = `${String(item.body ?? '')} and some words since cut`;
    const text = previousReadContext(doc, previous, then, new Map());
    expect(text).toContain('Said in 355. (the editor has edited this item since)');
  });

  it('a first read is told nothing', () => {
    expect(previousReadContext(doc, undefined, null, new Map())).toBe('');
  });
});
