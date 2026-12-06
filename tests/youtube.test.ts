/**
 * A YouTube video on its own line is an embed (Jamie, WT356, 2026-12-06).
 * See src/shared/youtube.ts for what counts and how each edition prints it.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { IssueDoc } from '../src/shared/types.ts';
import { youtubeBlock, youtubeVideo, withYouTubeEmbeds } from '../src/shared/youtube.ts';
import { renderWebsite } from '../src/shared/render/website.ts';
import { renderEmail } from '../src/shared/render/email.ts';
import { prosePieces } from '../src/shared/render/audio.ts';
import { markdownToSafeHtml } from '../src/shared/markdown.ts';

const ID = 'dQw4w9WgXcQ';
const WATCH = `https://www.youtube.com/watch?v=${ID}`;

const fixture = () =>
  JSON.parse(readFileSync(fileURLToPath(new URL('../fixtures/representative-issue.json', import.meta.url)), 'utf8')) as IssueDoc;

/** The fixture, with the long Journal post carrying two videos the way WT356 did. */
function withVideos(): IssueDoc {
  const doc = fixture();
  const post = doc.items['journal-long']!;
  post.body = `${post.body}\n\nHere is what that looks like:\n\n${WATCH}\n\nhttps://youtu.be/${ID}?t=90\n\nMore words after.`;
  return doc;
}

describe('youtubeVideo', () => {
  it('reads every form of a video address', () => {
    expect(youtubeVideo(WATCH)).toEqual({ id: ID });
    expect(youtubeVideo(`https://youtu.be/${ID}`)).toEqual({ id: ID });
    expect(youtubeVideo(`https://m.youtube.com/watch?v=${ID}&t=1m30s`)).toEqual({ id: ID, start: 90 });
    expect(youtubeVideo(`https://www.youtube.com/shorts/${ID}`)).toEqual({ id: ID });
    expect(youtubeVideo(`https://www.youtube.com/live/${ID}?si=abc`)).toEqual({ id: ID });
    expect(youtubeVideo(`https://www.youtube-nocookie.com/embed/${ID}?start=12`)).toEqual({ id: ID, start: 12 });
  });

  it('is null for anything that is not one video', () => {
    expect(youtubeVideo('https://www.youtube.com/@jamie')).toBeNull();
    expect(youtubeVideo('https://www.youtube.com/playlist?list=PL123')).toBeNull();
    expect(youtubeVideo('https://example.com/watch?v=dQw4w9WgXcQ')).toBeNull();
    expect(youtubeVideo('not a url')).toBeNull();
  });
});

describe('youtubeBlock', () => {
  it('is a bare URL, a bracketed one, Micro.blog’s autolink, or an iframe', () => {
    expect(youtubeBlock(WATCH)).toEqual({ id: ID });
    expect(youtubeBlock(`<${WATCH}>`)).toEqual({ id: ID });
    expect(youtubeBlock(`[www.youtube.com/watch](${WATCH})`)).toEqual({ id: ID });
    expect(youtubeBlock(`<iframe width="560" src="https://www.youtube.com/embed/${ID}?start=5" allowfullscreen></iframe>`))
      .toEqual({ id: ID, start: 5 });
  });

  it('is not a link with words of Jamie’s, or a URL inside a sentence', () => {
    expect(youtubeBlock(`[Watch the talk](${WATCH})`)).toBeNull();
    expect(youtubeBlock(`[youtube](${WATCH})`)).toBeNull();
    expect(youtubeBlock(`[www.youtube](${WATCH})`)).toBeNull();
    expect(youtubeBlock(`See ${WATCH} for more.`)).toBeNull();
    expect(youtubeBlock(`${WATCH}\nand a second line`)).toBeNull();
    expect(youtubeBlock(`${WATCH}&feature=shared This is my explanation.`)).toBeNull();
    expect(youtubeBlock(`    ${WATCH}`)).toBeNull();
    expect(withYouTubeEmbeds(`Example:\n\n    ${WATCH}`, 'website')).toBe(`Example:\n\n    ${WATCH}`);
  });
});

describe('the editions', () => {
  it('the website plays it, and keeps a line to YouTube', () => {
    const web = renderWebsite(withVideos());
    expect(web).toContain(`<div class="video-embed"><iframe src="https://www.youtube-nocookie.com/embed/${ID}" title="YouTube video"`);
    expect(web).toContain(`src="https://www.youtube-nocookie.com/embed/${ID}?start=90"`);
    expect(web).toContain(`[Watch it on YouTube](${WATCH})`);
    expect(web).toContain(`[Watch it on YouTube](${WATCH}&t=90s)`);
    // The video URL is never tagged: it is not a link a reader follows out.
    expect(web).not.toMatch(/youtube[^\s)]*ref=weekly-thing/);
  });

  it('the email keeps the address alone on its line, for Buttondown to embed', () => {
    const email = renderEmail(withVideos());
    expect(email).toMatch(new RegExp(`\\n\\n${WATCH.replace(/[.?]/g, '\\$&')}\\n\\n`));
    expect(email).toContain(`\n\n${WATCH}&t=90s\n\n`);
    expect(email).not.toContain('<iframe');
  });

  it('a link with Jamie’s words stays a link in both', () => {
    const doc = fixture();
    doc.items['journal-long']!.body += `\n\n[Watch the talk](${WATCH})`;
    expect(renderWebsite(doc)).toContain(`[Watch the talk](${WATCH})`);
    expect(renderEmail(doc)).toContain(`[Watch the talk](${WATCH})`);
  });

  it('leaves a video address in fenced code as written', () => {
    const text = `\`\`\`\n\n${WATCH}\n\n\`\`\``;
    expect(withYouTubeEmbeds(text, 'website')).toBe(text);
  });

  it('closes a fence only on the same character, at least as long', () => {
    for (const text of [
      `\`\`\`\`\n\`\`\`\n\n${WATCH}\n\n\`\`\`\`\``,
      `~~~\n\`\`\`\n\n${WATCH}\n\n~~~`,
    ]) expect(withYouTubeEmbeds(text, 'website')).toBe(text);
    expect(withYouTubeEmbeds(`~~~\ncode\n~~~\n\n${WATCH}`, 'website')).toContain('<iframe');
  });

  it('links the video in the email\u2019s own frames, where Buttondown embeds nothing', () => {
    const doc = fixture();
    doc.items['quote-kay']!.commentary = `Watch it:\n\n${WATCH}`;
    const email = renderEmail(doc);
    expect(email).toContain(`Watch it on YouTube</a>`);
    expect(email).toContain(`href="${WATCH}"`);
  });
});

describe('the podcast', () => {
  it('says there is a video where it sits, once for two together', () => {
    const pieces = prosePieces(`Here is what that looks like:\n\n${WATCH}\n\nhttps://youtu.be/${ID}\n\nMore words after.`);
    expect(pieces.map((p) => p.text)).toEqual([
      'Here is what that looks like.',
      'There are videos here. You can watch them in the newsletter.',
      'More words after.',
    ]);
  });

  it('says one video as one', () => {
    expect(prosePieces(`Look.\n\n${WATCH}`).map((p) => p.text))
      .toEqual(['Look.', 'There is a video here. You can watch it in the newsletter.']);
  });

  it('never reads the address aloud', () => {
    const said = prosePieces(`${WATCH}\n\nAnd then.\n\n${WATCH}`).map((p) => p.text).join(' ');
    expect(said).not.toContain('youtube');
  });
});

describe('the canvas', () => {
  it('shows the video’s frame, linked to it, only when asked', () => {
    const html = markdownToSafeHtml(`Look.\n\n${WATCH}`, { videos: true });
    expect(html).toContain(`<a class="yt-card" href="${WATCH}" target="_blank" rel="noreferrer"><img src="https://i.ytimg.com/vi/${ID}/hqdefault.jpg" alt="">`);
    expect(markdownToSafeHtml(`Look.\n\n${WATCH}`)).not.toContain('yt-card');
  });
});
