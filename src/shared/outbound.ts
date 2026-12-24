/**
 * Outbound links say which issue sent the reader, and nothing about the reader.
 *
 * Every link an edition prints out of the newsletter carries the issue as
 * `ref=weekly-thing-N`, and the same issue as UTM tags (Jamie, 2026-12-06:
 * "a ref tag to outbound links using an issue tag like weekly-thing-356 …
 * the UTM tags for the same. NEVER identifying the person, only referencing
 * the issue"). Most analytics read UTM, and Tinylytics reads `utm_source` ahead
 * of `ref` when a link has both, so the source carries the issue as well:
 * with plain `weekly-thing` there, its Source column said the same for every
 * issue (issue #27; Jamie, 2026-12-24).
 *
 *   ref=weekly-thing-356
 *   utm_source=weekly-thing-356      (the issue too, since 2026-12-24)
 *   utm_medium=web | email | podcast   (which edition the click came from)
 *   utm_campaign=weekly-thing-356
 *
 * No value here is ever per reader: no Liquid, no subscriber field, no id.
 * The tags are the same for everyone who got that edition of that issue.
 *
 * Applied on output only (finishEdition, the podcast's chapters), like the
 * image rehost: items keep the URLs Jamie and the sources wrote, so the
 * link check, "Linked before", write-back to Pinboard and Micro.blog, and
 * the site's links.json (publish.ts reads items, not the edition) never see
 * a tag. `canonicalUrl` drops `ref` and `utm_*`, so any copy of an edition
 * that is read back still keys to the same link.
 *
 * Left alone:
 * - The newsletter's own pages (weekly.thingelstad.com, thingy.thingelstad.com):
 *   the archive, the members page, Ask Thingy. They are navigation inside the
 *   newsletter, and carry refs of their own where one is wanted. And its own
 *   files (files.thingelstad.com): the episode's MP3 counts no clicks.
 * - YouTube: a video's URL on a line of its own is an embed, and Buttondown
 *   only embeds the URL it recognises.
 * - A signed URL (S3, CloudFront, Google Cloud): a parameter added after
 *   signing breaks the signature.
 * - Anything with Liquid in it: the template's own links (the membership
 *   button), never Jamie's.
 * - Images, video sources, and anything inside code.
 *
 * weekly.thingelstad.com tags the issues sent before WT357 the same way as it
 * builds, with a copy of taggedUrl (its apps/site/lib/outbound.js). Its
 * tests/unit/outbound.test.mjs imports this file from the sibling checkout and
 * holds the two equal over every URL in the archive: change them together.
 */

export type Medium = 'web' | 'email' | 'podcast';

export function issueTag(issueNumber: number): string {
  return `weekly-thing-${issueNumber}`;
}

const NEWSLETTER_HOSTS = new Set(['weekly.thingelstad.com', 'thingy.thingelstad.com', 'files.thingelstad.com']);
const VIDEO_HOSTS = /(?:^|\.)(?:youtube\.com|youtube-nocookie\.com|youtu\.be)$/;
const SIGNED = /^(?:x-amz-signature|x-amz-credential|signature|key-pair-id|x-goog-signature)$/i;
/** What we set, and so what an older value of is dropped first: `ref` and every UTM tag. */
const OURS = /^(?:ref|utm_[a-z_]*)$/i;

/**
 * The URL with the issue's tags, or the URL untouched when it is not one to
 * tag. The original is kept byte for byte apart from the query: its path,
 * its other parameters in their order, and its fragment, which goes back
 * after the query (a `#…` written before a `?ref=` is how WT356's nnxyz
 * link broke, and the URL API would also re-encode a path it did not need to).
 */
export function taggedUrl(url: string, issueNumber: number, medium: Medium): string {
  if (!/^https?:\/\//i.test(url) || /\{[{%]/.test(url)) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (NEWSLETTER_HOSTS.has(host) || VIDEO_HOSTS.test(host)) return url;
  if ([...parsed.searchParams.keys()].some((k) => SIGNED.test(k))) return url;

  const hashAt = url.indexOf('#');
  const fragment = hashAt >= 0 ? url.slice(hashAt) : '';
  const beforeHash = hashAt >= 0 ? url.slice(0, hashAt) : url;
  const queryAt = beforeHash.indexOf('?');
  const base = queryAt >= 0 ? beforeHash.slice(0, queryAt) : beforeHash;
  const query = queryAt >= 0 ? beforeHash.slice(queryAt + 1) : '';

  const kept = query.split('&').filter((pair) => {
    if (!pair) return false;
    const name = pair.split('=')[0] ?? '';
    let decoded = name;
    try { decoded = decodeURIComponent(name); } catch { /* keep the raw name */ }
    return !OURS.test(decoded);
  });
  const tag = issueTag(issueNumber);
  const ours = [`ref=${tag}`, `utm_source=${tag}`, `utm_medium=${medium}`, `utm_campaign=${tag}`];
  // A bare origin ("https://example.com") gets its root slash, as a browser would send it.
  const path = /^https?:\/\/[^/]+$/i.test(base) ? `${base}/` : base;
  return `${path}?${[...kept, ...ours].join('&')}${fragment}`;
}

// ── tagging a whole edition ──────────────────────────────────────────────

/** A placeholder no edition contains, for text already handled. */
const HOLD = '\u0000';

/**
 * Fenced code, inside a quote or a list too: the fence may follow indentation
 * and `>` markers, is three or more backticks or tildes, and closes with at
 * least as many of the same; one never closed runs to the end, as CommonMark
 * reads it (Codex on #22).
 */
const FENCE = /^([ \t]*(?:>[ \t]?)*[ \t]*)(([`~])\3{2,})[^\n]*\n[\s\S]*?(?:^[ \t]*(?:>[ \t]?)*[ \t]*\2\3*[ \t]*$|(?![\s\S]))/gm;
const CODE_SPAN = /(`+)[\s\S]*?\1/g;
/** Code the email has already rendered to HTML (Membership, a Thingy echo): held whole (Codex on #22). */
const HTML_CODE = /<(pre|code)\b[^>]*>[\s\S]*?<\/\1>/gi;
const ANCHOR = /<a\b[^>]*>[\s\S]*?<\/a>/gi;
const HTML_TAG = /<\/?[A-Za-z][^>]*>/g;
const AUTOLINK = /<(https?:\/\/[^\s<>]+)>/g;
/**
 * `](destination "title")`: a Markdown link's or image's target (one level of
 * parentheses inside), its title in any of CommonMark's three quotings, with
 * the spaces CommonMark allows inside the parentheses (Codex on #22).
 */
const MD_DEST = /\]\([ \t]*((?:[^()\s]|\([^()\s]*\))*)((?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?)[ \t]*\)/g;
// A held placeholder (\u0000) ends a URL: in the email's pre-rendered HTML a
// bare URL can run straight into a held </p> (Codex on #22).
const BARE = /https?:\/\/(?:[^\s<>()[\]"'`\u0000]|\([^\s<>()"'`\u0000]*\))+/g;
/** `[label]: destination "title"`, a reference definition on a line of its own. */
const REF_DEF = /^([ ]{0,3}\[([^\]]+)\]:[ \t]*)(<[^>\n]*>|\S+)([^\n]*)$/gm;
/** The labels images use by reference: `![alt][label]`, `![label][]`, `![label]`. */
const IMAGE_REF = /!\[([^\]]*)\](?:\[([^\]]*)\])?(?!\()/g;
const refLabel = (label: string) => label.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * The `[` that opens the label a `]` at `close` ends, or -1. Counts nested
 * brackets and skips escaped ones, so in `[![alt](img)](href)` the outer
 * `]` finds the first `[`.
 */
function openOf(text: string, close: number): number {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    const c = text[i];
    if ((c === '[' || c === ']') && text[i - 1] === '\\') continue;
    if (c === ']') depth++;
    else if (c === '[') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** An attribute's or rendered text's URL as written: every character reference decoded (Codex on #22). */
const NAMED: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
const decodeAttr = (v: string) => v.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(amp|quot|apos|lt|gt));/gi,
  (m, dec?: string, hex?: string, name?: string) =>
    dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : NAMED[name!.toLowerCase()] ?? m);
const encodeAttr = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * An indented code block: lines of four spaces or a tab that open after a
 * blank line, and the indented or blank lines that carry on from there.
 * Held whole, so a command a reader copies keeps its URL (Codex on #22). A
 * nested list's indented lines look the same and are held too; they lose
 * their tags, never their words.
 */
function holdIndentedCode(text: string, hold: (s: string) => string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let inCode = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const indented = /^(?: {4}|\t)/.test(line);
    const blank = !line.trim();
    if (indented && (inCode || i === 0 || !lines[i - 1]!.trim())) {
      inCode = true;
      out.push(hold(line));
    } else {
      if (!blank) inCode = false;
      out.push(line);
    }
  }
  return out.join('\n');
}

/**
 * Every outbound link in an edition's text, tagged: Markdown links, HTML
 * `<a href>`, `<https://…>` autolinks, and bare URLs (the site's Markdown
 * and Buttondown both turn those into links). Image and video sources,
 * other tags' attributes, and code are left as they are.
 */
export function tagOutboundLinks(text: string, issueNumber: number, medium: Medium): string {
  const tag = (url: string) => taggedUrl(url, issueNumber, medium);
  const held: string[] = [];
  const hold = (s: string) => `${HOLD}${held.push(s) - 1}${HOLD}`;

  let out = holdIndentedCode(text.replace(HTML_CODE, hold), hold)
    .replace(FENCE, hold)
    .replace(CODE_SPAN, hold)
    .replace(AUTOLINK, (_m, url: string) => hold(`<${tag(url)}>`))
    // A whole <a>…</a> is held, so its words stay as written even when they are a URL.
    .replace(ANCHOR, (a) => hold(a.replace(/(\shref\s*=\s*)(["'])(.*?)\2/i, (_a, pre: string, q: string, v: string) =>
      `${pre}${q}${encodeAttr(tag(decodeAttr(v)))}${q}`)))
    .replace(HTML_TAG, hold);

  // Reference definitions: the destination tagged, unless an image uses it,
  // and the line held whole so the bare-URL pass cannot wrap it in an <a>,
  // which would leave the definition unresolved (Codex on #22).
  const imageLabels = new Set([...out.matchAll(IMAGE_REF)].map((m) => refLabel(m[2] || m[1]!)));
  const defined = new Set<string>();
  out = out.replace(REF_DEF, (line, lead: string, label: string, dest: string, rest: string) => {
    defined.add(refLabel(label));
    if (imageLabels.has(refLabel(label))) return hold(line);
    const angled = dest.startsWith('<');
    const url = angled ? dest.slice(1, -1) : dest;
    return hold(`${lead}${angled ? `<${tag(url)}>` : tag(url)}${rest}`);
  });

  // Markdown links and images, left to right. A link's label is held with
  // it, so a URL written as the label stays the words Jamie wrote; an
  // image's target is held untouched.
  let marked = '';
  let last = 0;
  for (const m of out.matchAll(MD_DEST)) {
    const close = m.index!;
    const end = close + m[0].length;
    const open = openOf(out, close);
    if (open > 0 && out[open - 1] === '!') {
      // An image whole, its alt text too: words, never a link (Codex on #22).
      const from = open - 1 >= last ? open - 1 : close;
      marked += out.slice(last, from) + hold(out.slice(from, end));
    } else {
      const from = open >= last ? open : close;
      const label = open >= last ? out.slice(open, close) : '';
      // A destination spelled with character references (`O&#39;Reilly`) is
      // left as written: tagging it would read the "#" as a fragment, and an
      // untagged link loses only its tags (Codex on #22).
      const dest = /&(?:#\d+|#x[0-9a-f]+|[a-z]+);/i.test(m[1]!) ? m[1]! : tag(m[1]!);
      marked += out.slice(last, from) + hold(`${label}](${dest}${m[2]})`);
    }
    last = end;
  }
  out = marked + out.slice(last);

  // A reference link's label is the words Jamie wrote, a URL included:
  // `[https://…][article]`, `[https://…][]`, or `[https://…]` alone, when a
  // definition gives it a destination (Codex on #22).
  out = out.replace(/\[([^\]\n]*)\](\[[^\]\n]*\])?/g, (m, label: string, ref?: string) => {
    if (!/https?:\/\//i.test(label)) return m;
    return defined.has(refLabel(ref && ref !== '[]' ? ref.slice(1, -1) : label)) ? hold(m) : m;
  });

  // A bare URL becomes a link to the tagged URL whose words are the URL as
  // written: the site and Buttondown would otherwise print the tags as text.
  // It is an HTML <a>, not Markdown, because the email's frames (Thingy,
  // Membership, a Quote) are raw HTML where Markdown is not read.
  out = out.replace(BARE, (url, at: number, all: string) => {
    // A destination no pass above recognised (`](…` or `<…`) is left as it
    // is: an <a> inside one breaks the link it belongs to.
    if (all.slice(at - 2, at) === '](' || all[at - 1] === '<') return url;
    // In HTML the email rendered already, a quotation mark around a URL is
    // an entity (`&quot;https://…&quot;`): the URL ends there (Codex on #22).
    const entity = /&(?:quot|apos|lt|gt|#0*39|#x0*27|#0*34|#x0*22);/i.exec(url);
    const after = entity ? url.slice(entity.index) : '';
    url = entity ? url.slice(0, entity.index) : url;
    // Sentence punctuation after a bare URL is the sentence's, not the URL's;
    // so is the closing "_" of `_https://…_` (Codex on #22). An underscore
    // ends a URL only when one opened before it.
    const trail = (all[at - 1] === '_' ? /[.,;:!?*_]+$/ : /[.,;:!?*]+$/).exec(url)?.[0] ?? '';
    const bare = url.slice(0, url.length - trail.length);
    // Inside HTML the email rendered already (a Quote, Membership, a Thingy
    // echo), "&" is written "&amp;": the URL is the decoded one, and the
    // anchor encodes it once (Codex on #22).
    const decoded = decodeAttr(bare);
    const tagged = tag(decoded);
    return (tagged === decoded ? bare : hold(`<a href="${encodeAttr(tagged)}">${decoded.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</a>`)) + trail + after;
  });

  // A held link label can hold an earlier hold (an HTML tag, a code span),
  // so restore until none are left.
  const restore = new RegExp(`${HOLD}(\\d+)${HOLD}`, 'g');
  while (out.includes(HOLD)) out = out.replace(restore, (_m, i: string) => held[Number(i)]!);
  return out;
}
