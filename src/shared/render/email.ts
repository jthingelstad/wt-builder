/**
 * The Buttondown edition.
 *
 * The email is the website edition plus subscriber branching, not a different
 * document. Only this renderer knows about Liquid; the item carries one body.
 */

import type { IssueDoc, Item } from '../types.ts';
import { echoBlock } from '../echoes.ts';
import { markdownInlineToSafeHtml, markdownToSafeHtml } from '../markdown.ts';
import { mapYouTubeParagraphs, watchUrl } from '../youtube.ts';
import { lastSent } from '../sends.ts';
import type { Block } from './website.ts';
import { THINGY_LABEL, THINGY_ROLE, THINGY_URL, byline, nodeBlocks, nodeHeading } from './website.ts';
import type { PlannedNode } from './plan.ts';
import { bodyLines, planEdition, postBlocks, finishEdition, quoteAttribution } from './plan.ts';

/** A gifted subscriber is a Supporting Member too (Jamie, 2026-11-04: "gifted
 * should be treated the same as premium"), so never gets the invitation. */
export const PREMIUM_CONDITION = "subscriber.subscriber_type == 'premium' or subscriber.subscriber_type == 'gifted'";

/** Appended for subscribers who are already Supporting Members. */
export const MEMBER_THANKS = 'Thank you for being one.';

/**
 * Thingy's frame for email: one HTML block with inline styles (mail clients
 * keep those and little else) and the body rendered to HTML inside it, so no
 * mail-side Markdown parser has to look inside a div. Liquid passes through
 * untouched — Buttondown resolves it before the HTML is sent.
 */
const FRAME_STYLE = [
  'margin:0 0 1.6em', 'padding:14px 18px', 'border-left:3px solid #2f7d4f',
  'background:#f5f8f6', 'border-radius:0 8px 8px 0',
  "font-family:Georgia,'Source Serif 4','Times New Roman',serif", 'color:#1a1a1a',
].join(';');
const LABEL_STYLE = [
  "font-family:ui-monospace,Menlo,Consolas,monospace", 'font-size:12px', 'letter-spacing:.05em',
  'text-transform:uppercase', 'color:#5f6b63', 'margin:0 0 8px',
].join(';');
const LINK_STYLE = 'color:#2f7d4f;text-decoration:none;font-weight:600';

export function thingyEmailFrame(inner: string[]): Block {
  return [
    `<div class="from-thingy" style="${FRAME_STYLE}">`,
    `<p style="${LABEL_STYLE}"><a href="${THINGY_URL}" style="${LINK_STYLE}">${THINGY_LABEL}</a>, ${THINGY_ROLE}</p>`,
    ...inner,
    '</div>',
  ].join('\n');
}

/**
 * Words the email frames itself (a Quote, Membership, Thingy's echoes),
 * turned to HTML here, where Buttondown embeds nothing: a video on its own
 * line becomes a link to it (youtube.ts; Codex on #24).
 */
const html = (markdown: string | undefined) => markdownToSafeHtml(
  mapYouTubeParagraphs(postBlocks(markdown).join('\n\n'), (v) => `[Watch it on YouTube](${watchUrl(v)})`));

/**
 * Words from the issue, made inert to Buttondown's template engine. The body
 * Buttondown receives is a template: "{{ … }}", "{% … %}" or "{# … #}" in a
 * title, a comment, or a post was run as code (review 2026-09-27 §3). A
 * zero-width space after the brace breaks the delimiter whichever runs
 * first, the template engine or the Markdown, and the reader still sees the
 * braces. The renderer's own tags — the membership branch, the button's
 * prefilled email, the open pixel — are added around this, never through it.
 */
export function inertTemplate(text: string): string {
  return text.replace(/\{(?=[{%#])/g, '{\u200b');
}

// ── the pull quote ────────────────────────────────────────────────────────

// No colour on the words, the name or the line: they take the email's own,
// which Buttondown turns light in dark mode. WT354's words were set #1a1a1a
// and went dark on dark (Jamie, 2026-10-25). The bar is the only colour.
const QUOTE_FRAME_STYLE = 'margin:0 0 1.6em';
const QUOTE_BAR_STYLE = ['margin:0 0 12px', 'padding:2px 0 2px 18px', 'border-left:4px solid #1a5eb6'].join(';');
const QUOTE_WORDS_STYLE = ['margin:0 0 10px', 'font-size:24px', 'line-height:1.35', 'font-weight:700'].join(';');
const QUOTE_LAST_STYLE = QUOTE_WORDS_STYLE.replace('margin:0 0 10px', 'margin:0');
const QUOTE_PAST_BAR = 'margin-left:22px';
const QUOTE_BY_STYLE = [`${QUOTE_PAST_BAR}`, 'margin-top:0', 'margin-bottom:12px', 'font-size:16px'].join(';');

/**
 * A Quote in email: the website's pull quote with its look inline, one HTML
 * block like Thingy's frame. Not a Markdown blockquote: Buttondown draws
 * every blockquote as the same card, so a Quote looked like a passage
 * quoted under a link (Jamie, 2026-10-25). The words beside the bar, then,
 * past the bar as on the website, who said them when Jamie says and
 * Jamie's line about it in the email's own type.
 */
export function quoteEmailBlocks(item: Item): Block[] {
  const lines = bodyLines(item.body);
  if (!lines.length) return [];
  const who = quoteAttribution(item);
  const line = String(item.commentary ?? '').trim();
  const words = html(inertTemplate(lines.join('\n\n'))).replace(/<p>/g, `<p style="${QUOTE_WORDS_STYLE}">`);
  const last = words.lastIndexOf(`<p style="${QUOTE_WORDS_STYLE}">`);
  return [[
    `<div class="pull-quote" style="${QUOTE_FRAME_STYLE}">`,
    `<div style="${QUOTE_BAR_STYLE}">`,
    `${words.slice(0, last)}<p style="${QUOTE_LAST_STYLE}">${words.slice(last + `<p style="${QUOTE_WORDS_STYLE}">`.length)}`,
    '</div>',
    ...(who ? [`<p style="${QUOTE_BY_STYLE}">\u2014 ${markdownInlineToSafeHtml(inertTemplate(who))}</p>`] : []),
    ...(line ? [`<div style="${QUOTE_PAST_BAR}">`, html(inertTemplate(line)), '</div>'] : []),
    '</div>',
  ].join('\n')];
}

/**
 * Membership, wrapped in subscriber branching inside Thingy's frame, so the
 * attribution survives either path.
 */
/**
 * The one thing a reader can do about membership: the button, as every issue
 * before the builder had it. It goes to the members page with the reader's
 * email filled in and the issue as the ref. That page offers the year and a
 * one-time gift of any amount; this section and its button offer the year
 * alone (Jamie, 2026-09-20), and the drafting prompt never mentions the gift.
 */
export function membershipButton(issueNumber: number): string {
  return [
    '<p style="text-align:center; padding:10px 0; font-size: 16px; font-weight: bold;">',
    `<buttondown-button href="https://weekly.thingelstad.com/members/?email={{ subscriber.email | urlencode }}&ref=WT${issueNumber}">Become a Supporting Member</buttondown-button>`,
    '</p>',
  ].join('\n');
}

export function membershipBlocks(item: Item, issueNumber: number): Block[] {
  const body = bodyLines(item.body).join(' ');
  if (!body) return [];

  // A drafted thank-you stands alone for existing members; without one,
  // the historical form - the invitation with the static line appended.
  const thanks = String(item.member_thanks ?? '').trim() || `${body} ${MEMBER_THANKS}`;
  const branch = [
    `{% if ${PREMIUM_CONDITION} %}`,
    html(inertTemplate(thanks)),
    '{% else %}',
    html(inertTemplate(String(item.body ?? ''))),
    membershipButton(issueNumber),
    '{% endif %}',
  ];
  return item.authorship === 'Thingy' ? [thingyEmailFrame(branch)] : [inertTemplate(byline(item)), ...branch];
}

/**
 * Echoes in email: one frame around every echo, no branch. Each `echo` item
 * is its thread and its Ask-Thingy door; a single-body `echoes` item (WT350
 * and earlier) is its body as written.
 */
export function echoesBlocks(planned: PlannedNode, issueNumber: number): Block[] {
  const inner = planned.items
    .map(({ item }) => inertTemplate(item.type === 'echo' ? echoBlock(item, issueNumber) : String(item.body ?? '')))
    .filter((md) => bodyLines(md).length > 0);
  const first = planned.items[0]?.item;
  if (!inner.length || !first) return [];
  return first.authorship === 'Thingy'
    ? [thingyEmailFrame(inner.map(html))]
    : [inertTemplate(byline(first)), ...inner.flatMap((md) => postBlocks(md))];
}

function emailNodeBlocks(planned: PlannedNode, issueNumber: number): Block[] {
  // Every block here is the issue's own words and structure; none is Liquid.
  const { type } = planned.node;
  if (type !== 'membership' && type !== 'echoes' && type !== 'quote') {
    return nodeBlocks(planned, issueNumber, 'email').map(inertTemplate);
  }

  const body: Block[] = type === 'echoes'
    ? echoesBlocks(planned, issueNumber)
    : type === 'quote'
      ? planned.items.flatMap((entry) => quoteEmailBlocks(entry.item))
      : planned.items.flatMap((entry) => membershipBlocks(entry.item, issueNumber));
  if (!body.some((b) => b.trim())) return [];
  const heading = nodeHeading(planned);
  return heading ? [inertTemplate(heading), ...body] : body;
}

/**
 * The email's shape, matched to the issues Jamie sent before the builder
 * (WT349 compared side by side, 2026-09-20): no title in the body — the
 * subject carries it and Buttondown prints it — and a rule between sections.
 */
/**
 * The two other ways to take the issue, right under the intro: the page, and
 * the episode when the podcast has been sent (the podcast page otherwise).
 */
export function otherWaysLine(doc: IssueDoc): string {
  const n = doc.issue.number;
  const read = `[Read this issue online](https://weekly.thingelstad.com/archive/${n}/)`;
  // The last good episode: a failed re-render still leaves that mp3 in place.
  const audio = lastSent(doc.sends?.podcast)?.url;
  const listen = audio
    ? `[Listen to it](${audio})`
    : '[Listen to it](https://weekly.thingelstad.com/podcast/)';
  return `_${read} · ${listen}_`;
}

/**
 * The email edition. `tagged: false` leaves out the issue's outbound link
 * tags (outbound.ts), for the deliverability checks: they trace each link
 * back to the item that prints it, and a filter scores a tagged link the same.
 */
export function renderEmail(doc: IssueDoc, { tagged = true }: { tagged?: boolean } = {}): string {
  const sections: string[] = [];
  let ways = false;
  for (const planned of planEdition(doc, 'email')) {
    const blocks = emailNodeBlocks(planned, doc.issue.number).filter((b) => b.trim().length > 0);
    if (!blocks.length) continue;
    if (!ways && planned.node.type === 'intro') {
      blocks.push(otherWaysLine(doc));
      ways = true;
    }
    sections.push(blocks.join('\n\n'));
  }
  // An issue with no intro still offers the other ways, up top.
  if (!ways) sections.unshift(otherWaysLine(doc));
  return finishEdition(doc, sections.join('\n\n---\n\n') + '\n\n' + openPixel(doc) + '\n', 'email', tagged);
}

/**
 * The open count, as every issue before the builder carried it: Tinylytics'
 * anonymous 1×1 named for the issue (`/email/<N>/`), never for the reader —
 * the email medium only, so the Buttondown web archive does not fire it.
 * Restored 2026-09-20 ("I want the pixel in there like we had before").
 */
export const TINYLYTICS_SITE = 'a2YQr3ZMqkySNYSwz4uF';
export function openPixel(doc: IssueDoc): string {
  return [
    "{% if medium == 'email' %}",
    `<img src="https://tinylytics.app/pixel/${TINYLYTICS_SITE}.gif?path=/email/${doc.issue.number}/" alt="tinylytics" style="width:1px;height:1px;border:0;" />`,
    '{% endif %}',
  ].join('\n');
}
