/**
 * The website edition.
 *
 * Rendered per item type from the canonical tree — never by converting one
 * flattened Markdown document (AGENTS.md, Guardrails).
 */

import type { IssueDoc, IssueNode, Item } from '../types.ts';
import { clockTime, shortDate, wallClock } from '../dates.ts';
import type { VideoTag } from '../body.ts';
import { splitBody, videoParts } from '../body.ts';
import { youtubeBlock } from '../youtube.ts';
import { echoBlocks } from '../echoes.ts';
import { linkUrl } from '../links.ts';
import type { PlannedItem, PlannedNode } from './plan.ts';
import { bodyLines, planEdition, postBlocks, finishEdition, quoteAttribution, quoteMarkdown } from './plan.ts';
import { markdownInlineToSafeHtml } from '../markdown.ts';

/** Blocks are joined by a blank line; a block is one Markdown paragraph. */
export type Block = string;

/**
 * Text that came from somewhere else — a bookmark's title, a photo's alt
 * text and place — printed as the words it is, never as markup.
 * "Styling the <textarea> element" opened a text box that swallowed the rest
 * of the issue, on the site and in the email, and an unbalanced `]` ends a
 * link early (review 2026-09-27 §3). The Markdown link and emphasis
 * characters are backslash-escaped and `<` `>` become entities. Jamie's own
 * commentary and bodies are Markdown he wrote, and never pass through here.
 */
export function escapeExternal(text: string): string {
  return text
    .replace(/[\\[\]*_`]/g, (c) => `\\${c}`)
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function byline(item: Item): string {
  return `_By ${item.attribution ?? item.authorship}_`;
}

// ── Thingy's frame ────────────────────────────────────────────────────────
//
// Thingy is Jamie's sidekick, showing up in the content from time to time.
// He identifies himself the same way everywhere and differently per channel:
// a labelled panel the site styles on the web, an inline-styled block in
// email, his own voice in audio (docs/rendering-contracts.md, Thingy
// attribution; Jamie, 2026-09-20). The label links to Thingy's own site, and
// the byline reads "From Thingy, my agent sidekick": the frame is in Jamie's
// voice, and "my agent sidekick" is what Jamie calls him (Thingy's persona,
// thingy.thingelstad.xyz persona/THINGY.md, approved 2026-11-03; it replaced
// "my agentic librarian").

export const THINGY_URL = 'https://thingy.thingelstad.com';
export const THINGY_LABEL = 'From Thingy';
export const THINGY_ROLE = 'my agent sidekick';

/**
 * The website frame: an HTML block the site styles (`.from-thingy` in
 * weekly.thingelstad.com's stylesheet), with Markdown inside. Each piece is
 * its own block so the blank lines between them let markdown-it treat the
 * div and label as raw HTML and the body as Markdown.
 */
export function thingyFrame(body: Block[]): Block[] {
  if (!body.length) return [];
  return [
    '<div class="from-thingy">',
    `<p class="from-thingy-label"><a href="${THINGY_URL}">${THINGY_LABEL}</a>, ${THINGY_ROLE}</p>`,
    ...body,
    '</div>',
  ];
}

// ── the pull quote ────────────────────────────────────────────────────────

/**
 * A Quote on the website: the words as a blockquote, who said them when
 * Jamie says, and Jamie's line about it, in a frame the site styles
 * (`.pull-quote` in weekly.thingelstad.com's stylesheet) so it stands apart
 * from a passage quoted under a link (Jamie, 2026-10-25). Built like
 * Thingy's frame: each piece its own block, so markdown-it reads the div
 * and the name as raw HTML and the quote and the line as Markdown. A name
 * or a line with no quote is an unwritten item, and prints nothing.
 */
export function quoteBlocks(item: Item): Block[] {
  const quote = quoteMarkdown(item);
  if (!quote) return [];
  const who = quoteAttribution(item);
  return [
    '<div class="pull-quote">',
    quote,
    // The name is Markdown, so a link renders; but as HTML, so the site
    // keeps its class. The canvas renderer opens links in a new tab, and
    // no other link on the issue page does.
    ...(who ? [`<p class="pull-quote-by">\u2014 ${markdownInlineToSafeHtml(who).replace(/ target="_blank" rel="noreferrer"/g, '')}</p>`] : []),
    ...postBlocks(item.commentary),
    '</div>',
  ];
}

/** Attribution for a Membership or Echoes body: Thingy's frame, or a plain byline. */
export function attributed(item: Item, body: Block[]): Block[] {
  if (!body.length) return [];
  return item.authorship === 'Thingy' ? thingyFrame(body) : [byline(item), ...body];
}

/**
 * The exact spot on OpenStreetMap, or null when the string is not "lat, lon".
 * OSM is where the place name came from (integrations/geocode.ts), so it is
 * also where the name links back to.
 */
export function osmUrl(coordinates: string | undefined): string | null {
  const m = /^(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)$/.exec(String(coordinates ?? '').trim());
  if (!m) return null;
  return `https://www.openstreetmap.org/?mlat=${m[1]}&mlon=${m[2]}#map=16/${m[1]}/${m[2]}`;
}

/** "![alt](url)", caption, and the metadata line, in that order. */
export function photoBlocks(item: Item): Block[] {
  const out: Block[] = [];
  const media = item.media;
  if (!media) return out;

  if (media.url) out.push(`![${escapeAlt(media.alt ?? '')}](${media.url})`);
  if (media.caption) out.push(media.caption);

  const parts: string[] = [];
  // The date, not the time of day: the photo is placed in the week, not the hour (2026-09-20).
  const w = wallClock(media.timestamp);
  if (w) parts.push(shortDate(w));
  if (media.location) {
    // The place name links to the exact coordinates when the camera knew them.
    const map = osmUrl(media.coordinates);
    const place = escapeExternal(media.location);
    parts.push(map ? `[${place}](${map})` : place);
  }
  if (parts.length) out.push(`_${parts.join(' · ')}_`);

  return out;
}

/** Haiku prints as one bold block with Markdown hard breaks between lines. */
export function haikuBlock(item: Item): Block {
  const lines = bodyLines(item.body);
  // An unwritten haiku would otherwise publish a bare "****".
  if (!lines.length) return '';
  return `**${lines.join('  \n')}**`;
}

/**
 * Alt text, inside `![…]`. markdown-it writes an image's alt from its plain
 * text only and drops every escape and entity, so escaping the way
 * `escapeExternal` does turned "snake_case" into "snakecase" and removed a
 * `<` outright. Only what would end the label early is escaped: a bracket
 * with no partner, and a backslash (which markdown-it drops from alt either
 * way, escaped or not). Line breaks fold to spaces, so a blank line cannot
 * split the image into a paragraph of raw text. A `<b>` stays as written —
 * inside an image it can only ever be alt text — and emphasis marks read as
 * emphasis.
 */
export function escapeAlt(raw: string): string {
  const text = raw.replace(/\s+/g, ' ');
  const unmatched = new Set<number>();
  const open: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '[') open.push(i);
    else if (text[i] === ']') {
      if (open.length) open.pop();
      else unmatched.add(i);
    }
  }
  for (const i of open) unmatched.add(i);
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    out += c === BACKSLASH || unmatched.has(i) ? BACKSLASH + c : c;
  }
  return out;
}

const BACKSLASH = String.fromCharCode(92);

/** "Description → **[linked title]**" (docs/rendering-contracts.md, Briefly). */
export function brieflyBlock(item: Item): Block {
  const link = `**[${escapeExternal(item.title ?? linkUrl(item) ?? '')}](${linkUrl(item)})**`;
  const commentary = String(item.commentary ?? '').trim();
  return commentary ? `${commentary} → ${link}` : link;
}

/** A Notable/Featured link: a linked heading, then commentary if there is any. */
export function linkBlocks(item: Item): Block[] {
  const out: Block[] = [`### [${escapeExternal(item.title ?? linkUrl(item) ?? '')}](${linkUrl(item)})`];
  const commentary = String(item.commentary ?? '').trim();
  if (commentary) out.push(commentary);
  return out;
}

/** What opens a quote, a list, a heading, or a fence. */
const OPENS_STRUCTURE = /^\s*(?:>|[-*+]\s|\d{1,9}[.)]\s|#{1,6}\s|```|~~~)/;
/**
 * The same, part way down a paragraph. CommonMark lets a numbered list
 * interrupt a paragraph only when it starts at 1, so "2026. What a year"
 * on its second line is still prose.
 */
const INTERRUPTS_PROSE = /^\s*(?:>|[-*+]\s|1[.)]\s|#{1,6}\s|```|~~~)/;

/** Prose and nothing else: the only kind of block a lead can be welded onto. */
function plainProse(block: string): boolean {
  // A video on its own line stays on its own line, where it embeds (youtube.ts).
  if (youtubeBlock(block)) return false;
  const [first = '', ...rest] = block.split('\n');
  return !OPENS_STRUCTURE.test(first) && !rest.some((line) => INTERRUPTS_PROSE.test(line));
}

/**
 * An ordinary Journal entry: a linked lead, then the post, then its photos.
 * The lead is the post's title when it has one — a titled post that stays in
 * the Journal keeps its name (2026-09-20) — and the time of day otherwise.
 *
 * A Journal moment is a sentence or two and flattens to one line. A post with
 * more structure than that — a list, several paragraphs, a quote — keeps it:
 * the lead carries the first paragraph and the rest prints as written
 * (WT351's "Podcast Improvements" post, 2026-09-21, whose bullets had been
 * welded onto one line as "- one - two - three").
 *
 * The lead is welded onto the first block only when that block is plain
 * prose. A post that opens with a quote, a list, a heading, or a lead-in line
 * with its list straight under it gets the lead on a line of its own, then
 * the post as written; one with no words at all gets no dash ("10:54 AM — >
 * quote", review 2026-09-27 §3). Its headings sit below the day's `###`.
 *
 * A Micro.blog photo post is prose then its `<img>` tags. Each image prints
 * as a block of its own, the way nine years of archive issues lay them out.
 * Welding the tags onto the sentence (WT350) put the pictures inside the
 * paragraph, where they lost their left edge.
 */
export function journalEntryBlocks(item: Item, edition: Edition = 'website'): Block[] {
  const w = wallClock(item.published_at);
  const title = String(item.title ?? '').trim();
  const { prose, tail } = splitBody(item.body);
  const blocks = withVideos(postBlocks(prose, 4), item, edition);
  const weld = blocks.length > 0 && plainProse(blocks[0]!);
  const [first = '', ...rest] = weld ? blocks : ['', ...blocks];
  const body = bodyLines(first).join(' ');
  const media = withVideos((tail.match(/<img\b[^>]*>|<video\b[^>]*>(?:[\s\S]*?<\/video>)?/gi) ?? []), item, edition);
  const link = (() => {
    if (!item.source_url) return '';
    // A title is bold, like a Briefly title; a time of day is not.
    if (title) return `**[${escapeExternal(title)}](${item.source_url})**`;
    return w ? `[${clockTime(w)}](${item.source_url})` : '';
  })();
  const lead = link && body ? `${link} — ${body}` : link || body;
  return [lead, ...rest, ...media].filter(Boolean);
}

/** The editions that print a post's blocks: the site page and the email. */
export type Edition = 'website' | 'email';

const attr = (value: string) => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/**
 * A Micro.blog video, as each edition can show it. The source is an HLS
 * stream: Safari plays it in a <video>, other browsers show the poster and
 * stall, and mail clients drop <video> altogether (Gmail, Outlook), so the
 * Beastbox post printed nothing under its words (WT352, the first video).
 *
 * - Website: the player, sized by the page (no 1920px width), then a line to
 *   the post, where Micro.blog's own player plays it in any browser.
 * - Email: the poster frame, linked to the post, then the same line. A
 *   picture and a link are what every mail client shows.
 */
export function videoBlocks(video: VideoTag, url: string | undefined, edition: Edition): Block[] {
  const href = url || video.src;
  if (edition === 'email') {
    return [
      video.poster && href ? `[![A frame from the video](${video.poster})](${href})` : '',
      href ? `**[▶ Watch the video](${href})**` : '',
    ].filter(Boolean);
  }
  if (!video.src) return [];
  const poster = video.poster ? ` poster="${attr(video.poster)}"` : '';
  return [
    `<video controls playsinline preload="none"${poster} src="${attr(video.src)}" style="width:100%;height:auto"></video>`,
    url ? `_Video not playing? [Watch it on the blog](${url})._` : '',
  ].filter(Boolean);
}

/** Blocks with each video tag in them printed for the edition; the words around it stay blocks of their own. */
function withVideos(blocks: Block[], item: Item, edition: Edition): Block[] {
  return blocks.flatMap((block) => videoParts(block).flatMap((part) =>
    typeof part === 'string' ? [part.trim()] : videoBlocks(part, item.source_url, edition)));
}

/**
 * A promoted post is a section of its own: its title is the heading and its
 * body prints whole. It carries no clock — the time belongs to the Journal
 * moment it stopped being.
 */
export function promotedBlocks(item: Item, edition: Edition = 'website'): Block[] {
  return withVideos(postBlocks(item.body), item, edition);
}

/**
 * Which section an item renders as. Placement wins over the tag the item was
 * captured with: a Pinboard link filed under Briefly renders as Briefly even
 * if it was tagged for Notable, or tagged not at all.
 */
function sectionOf(item: Item, node?: IssueNode): string {
  return (node?.label ?? item.section ?? '').toLowerCase();
}

function itemBlocks(entry: PlannedItem, node?: IssueNode, issueNumber?: number, edition: Edition = 'website'): Block[] {
  const { item } = entry;
  switch (item.type) {
    case 'currently': {
      const value = bodyLines(item.body).join(' ');
      return value ? [`**${item.label}:** ${value}`] : [];
    }
    case 'photo':
      return photoBlocks(item);
    case 'haiku':
      return [haikuBlock(item)];
    case 'pinboard_link':
      return sectionOf(item, node) === 'briefly' ? [brieflyBlock(item)] : linkBlocks(item);
    case 'journal_post':
      return item.presentation === 'promoted'
        ? promotedBlocks(item, edition)
        : journalEntryBlocks(item, edition);
    case 'membership':
    case 'echoes':
      // Attribution with no words under it is an unwritten item, not a credit.
      return attributed(item, postBlocks(item.body));
    case 'echo':
      // On its own (outside an Echoes node) an echo still carries its frame.
      return attributed(item, echoBlocks(item, issueNumber));
    case 'quote':
      return quoteBlocks(item);
    default:
      // Intro, outro, Markdown blocks: prose keeps its paragraphs.
      return postBlocks(item.body);
  }
}

/**
 * The heading a node prints, if it prints one. Photo, Haiku, and Membership
 * carry themselves; their names live in the builder's gutter, not the page.
 */
export function nodeHeading(planned: PlannedNode): string | null {
  const { node, items } = planned;
  if (!node.publishes_heading) return null;
  if (node.kind === 'promoted_item') {
    // A blank title is a missing one: '' is not null, and a cleared Title
    // printed a bare "## " (review 2026-09-27 round 2).
    const title = items[0]?.item.title;
    return `## ${title?.trim() ? escapeExternal(title) : node.label}`;
  }
  return `## ${node.label}`;
}

/**
 * The inside of Echoes: each echo as its thread and its door, or — for an
 * issue from before echoes were items (WT350 and earlier) — the one body as
 * it was written. Both shapes render; nothing was migrated.
 */
export function echoesInner(planned: PlannedNode, issueNumber?: number): Block[] {
  return planned.items.flatMap(({ item }) =>
    item.type === 'echo' ? echoBlocks(item, issueNumber) : postBlocks(item.body));
}

/**
 * Echoes is one frame around every echo — the section is Thingy's, not each
 * line — so the items are gathered first and attributed once.
 */
function echoesBlocks(planned: PlannedNode, issueNumber?: number): Block[] {
  const inner = echoesInner(planned, issueNumber).filter((b) => b.trim());
  const first = planned.items[0]?.item;
  if (!inner.length || !first) return [];
  return attributed(first, inner);
}

/**
 * Blocks for one node, used by the website and email editions alike. The
 * issue number is what the echoes' Ask-Thingy links attribute themselves to.
 */
export function nodeBlocks(planned: PlannedNode, issueNumber?: number, edition: Edition = 'website'): Block[] {
  const body: Block[] = [];
  const { node } = planned;

  if (planned.groups) {
    for (const group of planned.groups) {
      const items = group.items.flatMap((entry) => itemBlocks(entry, node, issueNumber, edition)).filter((b) => b.trim());
      if (!items.length) continue;
      if (group.weekday) body.push(`### ${group.weekday}`);
      body.push(...items);
    }
  } else if (node.type === 'echoes') {
    body.push(...echoesBlocks(planned, issueNumber));
  } else {
    for (const entry of planned.items) body.push(...itemBlocks(entry, node, issueNumber, edition));
  }

  // A heading over nothing is an unwritten section, not a section: an empty
  // Echoes printed "## Echoes" and stopped (WT350 dry run, 2026-09-20).
  if (!body.some((b) => b.trim())) return [];
  const heading = nodeHeading(planned);
  return heading ? [heading, ...body] : body;
}

/** The website edition; `tagged: false` leaves out the outbound link tags (outbound.ts). */
export function renderWebsite(doc: IssueDoc, { tagged = true }: { tagged?: boolean } = {}): string {
  const blocks: Block[] = [`# ${doc.issue.title}`];
  for (const planned of planEdition(doc, 'website')) {
    blocks.push(...nodeBlocks(planned, doc.issue.number));
  }
  return finishEdition(doc, blocks.filter((b) => b.trim().length > 0).join('\n\n') + '\n', 'website', tagged);
}
