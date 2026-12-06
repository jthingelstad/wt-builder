/**
 * A YouTube video on a line of its own is an embed (Jamie, 2026-12-06: "I
 * included two bare YouTube URLs. This was to get them to Buttondown which
 * embeds them. Can we support the same embedding on Weekly Thing and make it
 * a supported way to add a YouTube embed?").
 *
 * What counts: a paragraph that is only a video's address. That is a bare
 * URL (`https://www.youtube.com/watch?v=…`, `youtu.be/…`, `/shorts/…`,
 * `/live/…`, `/embed/…`), the same in angle brackets, Micro.blog's autolink
 * of one (`[www.youtube.com/watch](https://www.youtube.com/watch?v=…)`, which
 * is how it stores a bare URL), or a YouTube `<iframe>`. A link with words of
 * Jamie's own (`[Watch the talk](…)`) stays a link: the words are the point.
 *
 * Each edition prints it as it can show it:
 * - Website: the player, from youtube-nocookie.com (no cookie until it is
 *   played), lazy, the page's width at 16:9, then a line to YouTube for feed
 *   readers and anything else that drops an iframe.
 * - Email: the watch URL alone on its line, which Buttondown turns into its
 *   own embed (a frame with a play button, linked to the video).
 * - Podcast: a short cue where the video sits (audio.ts), so "here is what
 *   that looks like…" is not followed by silence.
 * - Canvas: the video's frame, so the editor shows a video and not a URL.
 *
 * The URL is never tagged (outbound.ts leaves YouTube alone): Buttondown only
 * embeds the address it recognises.
 */

export interface YouTubeVideo {
  id: string;
  /** Where to start, in seconds. */
  start?: number;
}

const HOSTS = /^(?:www\.|m\.|music\.)?(?:youtube\.com|youtube-nocookie\.com)$/i;
const ID = /^[A-Za-z0-9_-]{11}$/;

/** "90", "90s", "1m30s", "1h2m3s" as seconds. */
function seconds(value: string | null): number | undefined {
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value) || undefined;
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
  if (!m || !m[0]) return undefined;
  return (Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)) || undefined;
}

/** The video a URL plays, or null when it is not a YouTube video's address. */
export function youtubeVideo(url: string): YouTubeVideo | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  let id: string | undefined;
  if (/^(?:www\.)?youtu\.be$/i.test(u.hostname)) {
    id = u.pathname.split('/')[1];
  } else if (HOSTS.test(u.hostname)) {
    const [, first, second] = u.pathname.split('/');
    if (first === 'watch') id = u.searchParams.get('v') ?? undefined;
    else if (first === 'shorts' || first === 'live' || first === 'embed' || first === 'v') id = second;
  }
  if (!id || !ID.test(id)) return null;
  const start = seconds(u.searchParams.get('t') ?? u.searchParams.get('start'));
  return start ? { id, start } : { id };
}

const IFRAME = /^<iframe\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>\s*(?:<\/iframe>)?$/i;
const AUTOLINK = /^\[([^\]]*)\]\((\S+?)\)$/;

/** The video a paragraph is, when the paragraph is a video and nothing else. */
export function youtubeBlock(block: string): YouTubeVideo | null {
  // Four spaces or a tab make it an indented code block: an example, not a
  // video (Codex on #24).
  if (/^(?: {4}|\t)/.test(block)) return null;
  const text = block.trim();
  if (!text || text.includes('\n')) return null;
  const iframe = IFRAME.exec(text);
  if (iframe) return youtubeVideo(iframe[1]!.replace(/&amp;/g, '&'));
  const link = AUTOLINK.exec(text);
  if (link) {
    // Micro.blog's autolink names the address it links; words of Jamie's do not.
    const label = link[1]!.trim().replace(/^https?:\/\//i, '');
    const target = link[2]!.replace(/^https?:\/\//i, '');
    // It names the whole host at least: `[youtube](…)` is a word (Codex on #24).
    const host = target.split('/')[0]!;
    return label.length >= host.length && target.startsWith(label) ? youtubeVideo(link[2]!) : null;
  }
  // A URL and nothing else: words after it are Jamie's, and stay (Codex on #24).
  const bare = text.replace(/^<(.*)>$/, '$1');
  return /\s/.test(bare) ? null : youtubeVideo(bare);
}

export function watchUrl(v: YouTubeVideo): string {
  return `https://www.youtube.com/watch?v=${v.id}${v.start ? `&t=${v.start}s` : ''}`;
}

export function embedUrl(v: YouTubeVideo): string {
  return `https://www.youtube-nocookie.com/embed/${v.id}${v.start ? `?start=${v.start}` : ''}`;
}

/** The frame YouTube serves for every video. */
export function thumbnailUrl(v: YouTubeVideo): string {
  return `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`;
}

export type EmbedEdition = 'website' | 'email';

/** One video, as an edition prints it. */
export function youtubeEmbed(v: YouTubeVideo, edition: EmbedEdition): string {
  if (edition === 'email') return watchUrl(v);
  // One line inside a <div>: an HTML block to Markdown, passed through whole.
  const player = `<div class="video-embed"><iframe src="${embedUrl(v)}" title="YouTube video" loading="lazy" ` +
    'allow="accelerometer; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" ' +
    'referrerpolicy="strict-origin-when-cross-origin" allowfullscreen ' +
    'style="display:block;width:100%;height:auto;aspect-ratio:16/9;border:0"></iframe></div>';
  return `${player}\n\n[Watch it on YouTube](${watchUrl(v)})`;
}

/** A fence: three or more backticks or tildes, after up to three spaces. */
const FENCE = /^ {0,3}(([`~])\2{2,})/;

/**
 * Every paragraph of an edition that is a video, printed as the edition shows
 * one. Paragraphs are split on blank lines; fenced code is left as written.
 */
export function withYouTubeEmbeds(text: string, edition: EmbedEdition): string {
  return mapYouTubeParagraphs(text, (v) => youtubeEmbed(v, edition));
}

/** Each paragraph that is a video, replaced by what `print` makes of it. */
export function mapYouTubeParagraphs(text: string, print: (v: YouTubeVideo) => string): string {
  const out: string[] = [];
  let para: string[] = [];
  // The fence that opened the code we are in: only the same character, at
  // least as long, closes it (Codex on #24).
  let fenced = '';
  const flush = () => {
    if (!para.length) return;
    const video = para.length === 1 ? youtubeBlock(para[0]!) : null;
    out.push(video ? print(video) : para.join('\n'));
    para = [];
  };
  for (const line of text.split('\n')) {
    const fence = FENCE.exec(line)?.[1];
    if (fence && (!fenced || (fence[0] === fenced[0] && fence.length >= fenced.length && !line.trim().slice(fence.length).trim()))) {
      flush();
      fenced = fenced ? '' : fence;
      out.push(line);
      continue;
    }
    if (fenced) {
      out.push(line);
      continue;
    }
    if (!line.trim()) {
      flush();
      out.push(line);
      continue;
    }
    para.push(line);
  }
  flush();
  return out.join('\n');
}
