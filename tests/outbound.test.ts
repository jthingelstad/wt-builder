import { describe, expect, it } from 'vitest';
import { canonicalUrl } from '../src/shared/links.ts';
import { tagOutboundLinks, taggedUrl } from '../src/shared/outbound.ts';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { IssueDoc } from '../src/shared/types.ts';
import { audioScript } from '../src/shared/render/audio.ts';

const TAGS = 'ref=weekly-thing-356&utm_source=weekly-thing-356&utm_medium=web&utm_campaign=weekly-thing-356';

describe('taggedUrl', () => {
  it('adds the issue as ref and UTM tags', () => {
    expect(taggedUrl('https://words.filippo.io/nsa-advisory/', 356, 'web'))
      .toBe(`https://words.filippo.io/nsa-advisory/?${TAGS}`);
  });

  it('keeps the other parameters in order, and the fragment after the query', () => {
    expect(taggedUrl('https://example.com/a?x=1&y=2#part', 356, 'email'))
      .toBe('https://example.com/a?x=1&y=2&ref=weekly-thing-356&utm_source=weekly-thing-356&utm_medium=email&utm_campaign=weekly-thing-356#part');
  });

  it('replaces a ref and UTM tags written by hand or by another site', () => {
    expect(taggedUrl('https://throwingwood.com/?ref=wt356', 356, 'web')).toBe(`https://throwingwood.com/?${TAGS}`);
    expect(taggedUrl('https://example.com/?utm_source=hn&utm_content=x&id=4', 356, 'web'))
      .toBe(`https://example.com/?id=4&${TAGS}`);
  });

  it('gives a bare origin its root slash', () => {
    expect(taggedUrl('https://unkernel.dev', 356, 'web')).toBe(`https://unkernel.dev/?${TAGS}`);
  });

  it('keeps the path exactly as written', () => {
    expect(taggedUrl('https://en.wikipedia.org/wiki/Foo_(bar)', 356, 'web'))
      .toBe(`https://en.wikipedia.org/wiki/Foo_(bar)?${TAGS}`);
  });

  it('leaves the newsletter, YouTube, signed URLs, Liquid, and non-web links alone', () => {
    for (const url of [
      'https://weekly.thingelstad.com/archive/285/',
      'https://thingy.thingelstad.com/chat/?prompt=x',
      'https://files.thingelstad.com/weekly-thing/356/weekly-thing-356.mp3',
      'https://www.youtube.com/watch?v=ZWXcCeQ6DfU',
      'https://youtu.be/ZWXcCeQ6DfU',
      'https://bucket.s3.amazonaws.com/a.pdf?X-Amz-Signature=abc&X-Amz-Credential=x',
      'https://weekly.thingelstad.com/members/?email={{ subscriber.email | urlencode }}',
      'https://example.com/?e={{ subscriber.email }}',
      'mailto:jamie@example.com',
    ]) expect(taggedUrl(url, 356, 'web')).toBe(url);
  });

  it('still keys to the same link once tagged', () => {
    const url = 'https://example.com/a?x=1';
    expect(canonicalUrl(taggedUrl(url, 356, 'web'))).toBe(canonicalUrl(url));
  });
});

describe('tagOutboundLinks', () => {
  const tag = (text: string, medium: 'web' | 'email' = 'web') => tagOutboundLinks(text, 356, medium);

  it('tags Markdown links and leaves their words alone', () => {
    expect(tag('### [What to Make](https://words.filippo.io/nsa-advisory/)'))
      .toBe(`### [What to Make](https://words.filippo.io/nsa-advisory/?${TAGS})`);
    expect(tag('[https://a.com/x](https://a.com/x)')).toBe(`[https://a.com/x](https://a.com/x?${TAGS})`);
  });

  it('keeps a link title', () => {
    expect(tag('[a](https://a.com "A site")')).toBe(`[a](https://a.com/?${TAGS} "A site")`);
  });

  it('never tags an image, and tags the link around one', () => {
    expect(tag('![alt](https://img.example/p.jpg)')).toBe('![alt](https://img.example/p.jpg)');
    expect(tag('[![A frame](https://img.example/p.jpg)](https://example.com/post)'))
      .toBe(`[![A frame](https://img.example/p.jpg)](https://example.com/post?${TAGS})`);
  });

  it('tags <a href> and leaves other tags as they are', () => {
    const out = tag('<p><a href="https://a.com/?x=1&amp;y=2" target="_blank">https://a.com</a> <img src="https://img.example/p.png" alt=""></p>', 'email');
    expect(out).toContain('href="https://a.com/?x=1&amp;y=2&amp;ref=weekly-thing-356&amp;utm_source=weekly-thing-356&amp;utm_medium=email&amp;utm_campaign=weekly-thing-356"');
    expect(out).toContain('>https://a.com</a>');
    expect(out).toContain('<img src="https://img.example/p.png" alt="">');
  });

  it('links a bare URL to its tagged self, showing the URL as written', () => {
    expect(tag('See https://example.com/a.'))
      .toBe(`See <a href="https://example.com/a?${TAGS.replace(/&/g, '&amp;')}">https://example.com/a</a>.`);
  });

  it('tags a bare URL in HTML the email rendered already, ending it at the tag, encoding once', () => {
    const amp = TAGS.replace(/&/g, '&amp;');
    expect(tag('<p>See https://example.com/a</p>', 'email'))
      .toBe(`<p>See <a href="https://example.com/a?${amp.replace(/web/, 'email')}">https://example.com/a</a></p>`);
    expect(tag('<p>See https://example.com/?a=1&amp;b=2 now.</p>', 'email'))
      .toBe(`<p>See <a href="https://example.com/?a=1&amp;b=2&amp;${amp.replace(/web/, 'email')}">https://example.com/?a=1&amp;b=2</a> now.</p>`);
  });

  it('leaves a YouTube URL on its own line exactly as written', () => {
    expect(tag('Watch:\n\nhttps://www.youtube.com/watch?v=ZWXcCeQ6DfU\n\nNext.')).toBe('Watch:\n\nhttps://www.youtube.com/watch?v=ZWXcCeQ6DfU\n\nNext.');
  });

  it('tags a reference definition, and leaves one an image uses', () => {
    expect(tag('Read [this][article].\n\n[article]: https://example.com/post "The post"'))
      .toBe(`Read [this][article].\n\n[article]: https://example.com/post?${TAGS} "The post"`);
    expect(tag('[a]\n\n[a]: <https://example.com/a>')).toBe(`[a]\n\n[a]: <https://example.com/a?${TAGS}>`);
    const image = '![A frame][pic]\n\n[pic]: https://img.example/p.jpg';
    expect(tag(image)).toBe(image);
  });

  it('leaves code alone', () => {
    expect(tag('Run `curl https://a.com` now')).toBe('Run `curl https://a.com` now');
    expect(tag('```\nhttps://a.com\n```')).toBe('```\nhttps://a.com\n```');
    const indented = 'Try:\n\n    curl https://example.com/api\n    curl https://example.com/b\n\nThen https://c.com';
    expect(tag(indented)).toBe(indented.replace('Then https://c.com', `Then <a href="https://c.com/?${TAGS.replace(/&/g, '&amp;')}">https://c.com</a>`));
  });

  it('keeps a title in single quotes or parentheses', () => {
    expect(tag("[Read](https://example.com/post 'Article title')")).toBe(`[Read](https://example.com/post?${TAGS} 'Article title')`);
    expect(tag('[Read](https://example.com/post (Article title))')).toBe(`[Read](https://example.com/post?${TAGS} (Article title))`);
    expect(tag("![A](https://img.example/p.jpg 'A frame')")).toBe("![A](https://img.example/p.jpg 'A frame')");
  });

  it('never wraps a destination it does not recognise in an <a>', () => {
    expect(tag('[odd](https://example.com/a b c)')).toBe('[odd](https://example.com/a b c)');
  });

  it('leaves Liquid and the newsletter\'s own pages alone', () => {
    const button = '<buttondown-button href="https://weekly.thingelstad.com/members/?email={{ subscriber.email | urlencode }}&ref=WT356">Join</buttondown-button>';
    expect(tag(button, 'email')).toBe(button);
    expect(tag('[WT285](https://weekly.thingelstad.com/archive/285/)')).toBe('[WT285](https://weekly.thingelstad.com/archive/285/)');
  });

  it('fixes a fragment written before the ref', () => {
    expect(tag('[visit](https://nnxyz.thingelstad.xyz/visit/#floor=1&from=home)'))
      .toBe(`[visit](https://nnxyz.thingelstad.xyz/visit/?${TAGS}#floor=1&from=home)`);
  });

  it('leaves fenced code alone inside a quote or a list', () => {
    for (const code of [
      '> ~~~\n> curl https://example.com/api\n> ~~~',
      '- step\n\n  ```\n  curl https://example.com/api\n  ```',
    ]) expect(tag(code)).toBe(code);
  });

  it('keeps an emphasis underscore outside the URL, and one that belongs to it inside', () => {
    expect(tag('_https://example.com/post_ is it')).toBe(
      `_<a href="https://example.com/post?${TAGS.replace(/&/g, '&amp;')}">https://example.com/post</a>_ is it`);
    expect(tag('see https://example.com/a_b_')).toContain(`href="https://example.com/a_b_?`);
  });

  it('reads a destination with spaces inside its parentheses', () => {
    expect(tag('[Read]( https://example.com/post )')).toBe(`[Read](https://example.com/post?${TAGS})`);
    expect(tag('![a]( https://example.com/i.png )')).toBe('![a]( https://example.com/i.png )');
  });

  it('leaves a fence of four or more alone, closed by a longer one too', () => {
    for (const code of ['~~~~\ncurl https://example.com/api\n~~~~', '````\n```\nhttps://example.com/a\n```\n`````']) {
      expect(tag(code)).toBe(code);
    }
  });

  it('ends a bare URL at an encoded quotation mark in rendered HTML', () => {
    expect(tag('<p>See &quot;https://example.com/a&quot; now.</p>', 'email')).toBe(
      `<p>See &quot;<a href="https://example.com/a?${TAGS.replace(/utm_medium=web/, 'utm_medium=email').replace(/&/g, '&amp;')}">https://example.com/a</a>&quot; now.</p>`);
  });

  it('decodes character references in a rendered href before tagging it', () => {
    const out = tag('<a href="https://example.com/O&#39;Reilly">Read</a>', 'email');
    expect(out).toContain('href="https://example.com/O&#39;Reilly?ref=weekly-thing-356&amp;');
  });

  it('holds a fence that is never closed to the end', () => {
    const code = 'Run this:\n\n```sh\ncurl https://example.com/api';
    expect(tag(code)).toBe(code);
  });

  it('keeps a URL written as a reference link\u2019s label as the label', () => {
    const text = '[https://example.com/label][article] and [https://example.com/b][]\n\n[article]: https://example.com/target\n[https://example.com/b]: https://example.com/b';
    const out = tag(text);
    expect(out).toContain('[https://example.com/label][article] and [https://example.com/b][]');
    expect(out).toContain(`[article]: https://example.com/target?${TAGS}`);
    expect(out).not.toContain('<a ');
  });

  it('keeps an image\u2019s alt text as written, a URL in it too', () => {
    const img = '![https://example.com/alt](https://img.example/photo.jpg)';
    expect(tag(img)).toBe(img);
  });

  it('leaves a Markdown destination spelled with character references as written', () => {
    const link = '[Read](https://example.com/O&#39;Reilly)';
    expect(tag(link)).toBe(link);
  });

  it('leaves code the email already rendered to HTML alone', () => {
    for (const code of [
      '<p>Run <code>curl &quot;https://example.com/api&quot;</code> now.</p>',
      '<pre><code>curl https://example.com/api\n</code></pre>',
    ]) expect(tag(code, 'email')).toBe(code);
  });

  it('never puts anything about a reader in a link', () => {
    const out = tag('[a](https://a.com) https://b.com <a href="https://c.com">c</a>', 'email');
    expect(out).not.toMatch(/subscriber|\{\{|email=/);
  });
});

describe('the podcast chapters', () => {
  const doc = JSON.parse(readFileSync(fileURLToPath(new URL('../fixtures/representative-issue.json', import.meta.url)), 'utf8')) as IssueDoc;
  const urls = audioScript(doc).flatMap((b) => (b.chapter?.url ? [b.chapter.url] : []));

  it("tag a link's and a Journal post's chapter as the podcast's click", () => {
    expect(urls).toContain('https://avc.xyz/create-your-own-currency-with-flipcash?ref=weekly-thing-350&utm_source=weekly-thing-350&utm_medium=podcast&utm_campaign=weekly-thing-350');
    expect(urls.some((u) => u.startsWith('https://www.thingelstad.com/') && u.includes('utm_medium=podcast'))).toBe(true);
  });

  it("leave the issue's own page as it is", () => {
    expect(urls).toContain('https://weekly.thingelstad.com/archive/350/');
  });
});
