/**
 * Website verification, against a stubbed site: nothing here reaches the
 * network. What is asserted is what the Send view's card would say.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { IssueDoc } from '../src/shared/types.ts';
import { renderEmail } from '../src/shared/render/email.ts';
import { emailSubject, subjectFor } from '../src/server/publish.ts';
import * as buttondown from '../src/server/integrations/buttondown.ts';
import * as githubRepo from '../src/server/integrations/github.ts';
import * as librarian from '../src/server/integrations/librarian.ts';
import { inTurn, takeDir, verifierFor, verifyArchive, verifyButtondown, verifyWebsite } from '../src/server/verify.ts';

// Buttondown answers from here; nothing in this file reaches its API.
vi.mock('../src/server/integrations/buttondown.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/server/integrations/buttondown.ts')>()),
  getEmail: vi.fn(),
  getDelivery: vi.fn(async () => { throw new Error('the Buttondown check asked for delivery counts of a draft'); }),
}));

// The archive repo and the Librarian, likewise: answered here.
vi.mock('../src/server/integrations/github.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/server/integrations/github.ts')>()),
  diff: vi.fn(async () => ({ changed: [], unchanged: 0 })),
}));
vi.mock('../src/server/integrations/librarian.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/server/integrations/librarian.ts')>()),
  retrieve: vi.fn(async () => []),
}));

const doc = JSON.parse(
  readFileSync(fileURLToPath(new URL('../fixtures/representative-issue.json', import.meta.url)), 'utf8'),
) as IssueDoc;

/** The live page answers with this HTML; any other URL is a 404. */
function site(html: string) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    url.startsWith('https://weekly.thingelstad.com/archive/350/')
      ? new Response(html, { status: 200 })
      : new Response('', { status: 404 })));
}

const page = (body: string) =>
  `<html><body><h1>${doc.issue.title}</h1><img src="/img/jamie-thingelstad.jpg" alt="">${body}</body></html>`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the listening check hears the take that was sent', () => {
  // assess.py takes the last mp3 by name in its directory. WT356's second
  // take (8f32…) sorted before the first (d94a…), so the first was heard
  // again and its answer recorded for the second.
  it('keeps each take of an issue apart', () => {
    const first = takeDir(356, 'weekly-thing-356-d94a8105');
    const second = takeDir(356, 'weekly-thing-356-8f329edc');
    expect(first).not.toBe(second);
    expect(second.endsWith('/tmp/verify/wt356/weekly-thing-356-8f329edc')).toBe(true);
  });

  // An unchanged re-send keeps its take's name, and assess.py writes its clips
  // under fixed names: two listens at once would cut each other's audio.
  it('hears one take once at a time, and a failed listen does not stop the next', async () => {
    const log: string[] = [];
    const listen = (name: string, fails = false) => inTurn('/one/take', async () => {
      log.push(`${name} starts`);
      await new Promise((r) => setTimeout(r, 5));
      log.push(`${name} ends`);
      if (fails) throw new Error(name);
    });
    const first = listen('first', true);
    const second = listen('second');
    await expect(first).rejects.toThrow('first');
    await second;
    expect(log).toEqual(['first starts', 'first ends', 'second starts', 'second ends']);
  });
});

describe('the website check reads the page for hotlinks', () => {
  // Review 2026-09-27 §2.2: a first send shipped every new Journal photo as
  // the Micro.blog original. An image the page loads from anywhere but the
  // CDN (or the site itself) is a warning, with the URLs named.
  it('warns, naming each image the page loads from off the CDN', async () => {
    site(page([
      '<p><img src="https://files.thingelstad.com/weekly-thing/350/a.jpg" alt="kept"></p>',
      '<p><img alt="hotlinked" src="https://www.thingelstad.com/uploads/2026/dakota.jpg"></p>',
      "<p><img src='http://example.com/b.png'></p>",
    ].join('')));
    const { checks } = await verifyWebsite(doc);
    const hotlinks = checks.find((c) => c.label === 'No hotlinks');
    expect(hotlinks?.ok).toBeNull();
    expect(hotlinks?.items).toEqual([
      'https://www.thingelstad.com/uploads/2026/dakota.jpg',
      'http://example.com/b.png',
    ]);
  });

  it("leaves the template's avatar alone: no send can move it", async () => {
    site(page([
      '<div class="issue-byline"><img src="https://avatars.micro.blog/avatars/2025/14/1545.jpg" class="issue-byline-avatar"></div>',
      '<p><img src="https://files.thingelstad.com/weekly-thing/357/a.jpg" alt=""></p>',
    ].join('')));
    const { checks } = await verifyWebsite(doc);
    expect(checks.find((c) => c.label === 'No hotlinks')?.ok).toBe(true);
  });

  it('passes when every image is on the CDN or the site itself', async () => {
    site(page('<p><img src="https://files.thingelstad.com/weekly-thing/350/a.jpg" alt=""></p>'));
    const { checks } = await verifyWebsite(doc);
    expect(checks.find((c) => c.label === 'No hotlinks')?.ok).toBe(true);
  });
});

describe('the Buttondown check compares the subject as it was sent', () => {
  // Review round 2: the leg sends emailSubject (a brace-tag title broken
  // with a zero-width space, review 2026-09-27 §3). The check has to compare
  // against the same string, or every such draft reads as edited.
  const tagged = (): IssueDoc => {
    const d = structuredClone(doc);
    d.issue.title = 'Moving {{ braces }} and {% blocks %}';
    d.sends = { buttondown: { status: 'sent', at: '2026-09-28T12:00:00Z', external_id: 'em-test' } };
    return d;
  };
  const draft = (subject: string, d: IssueDoc) => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { throw new Error(`the Buttondown check reached off the machine: ${url}`); }));
    vi.mocked(buttondown.getEmail).mockResolvedValue({ subject, status: 'draft', body: renderEmail(d).trim() });
  };

  it('passes a draft whose subject is the one the leg sent', async () => {
    const d = tagged();
    draft(emailSubject(d), d);
    const { checks } = await verifyButtondown(d);
    expect(checks.find((c) => c.label === 'Subject')?.ok).toBe(true);
    expect(checks.find((c) => c.label === 'Body')?.ok).toBe(true);
  });

  it('records what Buttondown says the email is, for the Send view', async () => {
    const d = tagged();
    draft(emailSubject(d), d);
    expect((await verifyButtondown(d)).remote_status).toBe('draft');
  });

  it('warns when the draft carries the raw title, template tags and all', async () => {
    const d = tagged();
    expect(subjectFor(d)).not.toBe(emailSubject(d));
    draft(subjectFor(d), d);
    const { checks } = await verifyButtondown(d);
    expect(checks.find((c) => c.label === 'Subject')?.ok).toBeNull();
  });
});

describe('the website check waits for this send\'s deploy, not the last one', () => {
  // Review 2026-09-27 §2.3: the deploy wait ended as soon as the page
  // answered with the title, which the previous build already does. After
  // "podcast re-run, then website re-send" the check read the old page and
  // told Jamie to re-send the website, which he had just done.
  const FILE = 'wt350-take-2.mp3';
  const OLD = 'wt350-take-1.mp3';
  const audio = {
    audio_url: `https://files.thingelstad.com/weekly-thing/audio/${FILE}`,
    audio_chapters_url: `https://files.thingelstad.com/weekly-thing/audio/${FILE.replace('.mp3', '.chapters.json')}`,
    audio_transcript_url: `https://files.thingelstad.com/weekly-thing/audio/${FILE.replace('.mp3', '.vtt')}`,
  };
  const sentAt = (minutesAgo: number): IssueDoc => {
    const d = structuredClone(doc);
    const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
    d.sends = {
      podcast: { status: 'sent', at, url: audio.audio_url, audio },
      website: { status: 'sent', at, external_id: 'f00d', url: 'https://github.com/x/y/commit/f00d' },
    };
    return d;
  };
  const embedding = (file: string) => page([
    `<audio src="https://files.thingelstad.com/weekly-thing/audio/${file}"></audio>`,
    `<a href="https://files.thingelstad.com/weekly-thing/audio/${file.replace('.mp3', '.chapters.json')}">c</a>`,
    `<a href="https://files.thingelstad.com/weekly-thing/audio/${file.replace('.mp3', '.vtt')}">t</a>`,
  ].join(''));
  /** The site serves each page in turn (the last one from then on); the feed has this episode. */
  function deploys(...pages: string[]) {
    let served = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('https://weekly.thingelstad.com/archive/350/')) {
        const html = pages[Math.min(served++, pages.length - 1)]!;
        return new Response(html, { status: 200 });
      }
      if (url.startsWith('https://weekly.thingelstad.com/podcast.xml')) {
        return new Response(`<guid>weekly-thing-350-audio</guid><enclosure url="${audio.audio_url}"/>`, { status: 200 });
      }
      return new Response('', { status: 404 });
    }));
  }

  it('an old page, then the new one: it waits, and passes on the new deploy', async () => {
    vi.useFakeTimers();
    deploys(embedding(OLD), embedding(OLD), embedding(FILE));
    const pending = verifyWebsite(sentAt(1), { wait: true });
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    const { checks, recheckMs } = await pending;
    expect(recheckMs).toBeUndefined();
    expect(checks.find((c) => c.label === 'Page live')?.ok).toBe(true);
    expect(checks.find((c) => c.label === 'Page audio')?.ok).toBe(true);
    expect(checks.some((c) => c.ok === false)).toBe(false);
  });

  it('a page that never updates is waiting, with a recheck, not a problem', async () => {
    vi.useFakeTimers();
    deploys(embedding(OLD));
    const pending = verifyWebsite(sentAt(1), { wait: true });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const { checks, recheckMs } = await pending;
    expect(recheckMs).toBeGreaterThan(0);
    expect(checks.some((c) => c.ok === false)).toBe(false);
    expect(checks.find((c) => c.label === 'Page live')?.ok).toBeNull();
  });

  it('long after the send, a page without this audio is judged: re-send the website', async () => {
    deploys(embedding(OLD));
    const { checks, recheckMs } = await verifyWebsite(sentAt(180));
    expect(recheckMs).toBeUndefined();
    expect(checks.find((c) => c.label === 'Page audio')?.ok).toBe(false);
  });

  // WT355's second send changed only text: same title, same audio, so the
  // page from before it passed half a second after the commit.
  describe('a re-send that changed only text', () => {
    const COMMIT = '2026-11-14T22:00:15Z';
    const resent = (minutesAgo: number) => {
      const d = sentAt(minutesAgo);
      d.sends!.website!.committed_at = COMMIT;
      return d;
    };
    /** The page never changes in a way the check could see; the sitemap's date does. */
    function sitemaps(...dates: string[]) {
      let asked = 0;
      deploys(embedding(FILE));
      const pages = globalThis.fetch;
      vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.startsWith('https://weekly.thingelstad.com/sitemap.xml')
        ? new Response(`<url>\n<loc>https://weekly.thingelstad.com/archive/350/</loc>\n    <lastmod>${dates[Math.min(asked++, dates.length - 1)]}</lastmod></url>`, { status: 200 })
        : pages(url))));
      return () => asked;
    }

    it("waits until the sitemap carries this send's commit", async () => {
      vi.useFakeTimers();
      const asked = sitemaps('2026-11-14T15:57:54-06:00', '2026-11-14T15:57:54-06:00', '2026-11-14T16:00:15-06:00');
      const pending = verifyWebsite(resent(1), { wait: true });
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      const { checks, recheckMs } = await pending;
      expect(asked()).toBe(3);
      expect(recheckMs).toBeUndefined();
      expect(checks.find((c) => c.label === 'Page live')?.ok).toBe(true);
    });

    it('a deploy that never comes is said, not passed', async () => {
      sitemaps('2026-11-14T15:57:54-06:00');
      const waiting = await verifyWebsite(resent(1));
      expect(waiting.recheckMs).toBeGreaterThan(0);
      sitemaps('2026-11-14T15:57:54-06:00');
      const { checks } = await verifyWebsite(resent(180));
      expect(checks.find((c) => c.label === 'Page live')).toMatchObject({ ok: false });
    });
  });

  it('the recheck the Send view schedules is a waiting verdict', async () => {
    deploys(embedding(OLD));
    const verify = verifierFor('website')!;
    const { recheckMs, checks } = await verify(sentAt(1), false);
    expect(recheckMs).toBeGreaterThan(0);
    expect(checks.every((c) => c.ok !== false)).toBe(true);
  });
});

describe('a Buttondown failure recorded before last_sent still names its draft to verify', () => {
  // Such a state carried the draft id on itself and nothing else; the
  // checks read it as the Buttondown retry does (emailOf), not as nothing.
  const legacy = (): IssueDoc => {
    const d = structuredClone(doc);
    d.sends = {
      buttondown: { status: 'failed', at: '2026-09-20T15:00:00Z', error: 'Buttondown failed: 503', external_id: 'em-legacy' },
      archive: { status: 'sent', at: '2026-09-20T16:00:00Z', external_id: 'abc1234' },
    };
    return d;
  };

  it('the Buttondown check reads that draft', async () => {
    const d = legacy();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { throw new Error(`the Buttondown check reached off the machine: ${url}`); }));
    vi.mocked(buttondown.getEmail).mockClear();
    vi.mocked(buttondown.getEmail).mockResolvedValue({ subject: emailSubject(d), status: 'draft', body: renderEmail(d).trim() });
    const { checks } = await verifyButtondown(d);
    expect(vi.mocked(buttondown.getEmail)).toHaveBeenCalledWith('em-legacy');
    expect(checks.find((c) => c.label === 'Status')?.ok).not.toBe(false);
  });
});

describe('the Buttondown check reads complaints once the email has gone', () => {
  const sent = (): IssueDoc => {
    const d = structuredClone(doc);
    d.sends = { buttondown: { status: 'sent', at: '2026-10-03T16:00:00Z', external_id: 'em-sent' } };
    return d;
  };

  it('adds the Complaints line, keeps the counts, and looks again while they settle', async () => {
    const d = sent();
    const gone = new Date(Date.now() - 8 * 60 * 60_000).toISOString();
    vi.mocked(buttondown.getEmail).mockResolvedValue({ subject: emailSubject(d), status: 'sent', body: renderEmail(d).trim(), publish_date: gone });
    vi.mocked(buttondown.getDelivery).mockResolvedValueOnce({
      recipients: 1779, deliveries: 1764, temporary_failures: 11, permanent_failures: 1, complaints: 3, unsubscriptions: 5,
    });
    const out = await verifyButtondown(d, [{ number: d.issue.number - 1, metrics: { complaints: 0, unsubscriptions: 2 } }]);
    const line = out.checks.find((c) => c.label === 'Complaints')!;
    expect(line.ok).toBeNull();
    expect(line.detail).toContain('3 spam complaints (0.17%) · 5 unsubscribed');
    expect(line.items?.[0]).toContain(`WT${d.issue.number - 1}: 0 / 2`);
    expect(out.metrics).toEqual({ recipients: 1779, deliveries: 1764, complaints: 3, unsubscriptions: 5 });
    expect(out.settling).toBe(true);
    expect(out.recheckMs).toBe(6 * 60 * 60_000);
  });
});

describe('the archive check asks the Librarian for this issue exactly', () => {
  const sent = (): IssueDoc => {
    const d = structuredClone(doc);
    d.sends = { archive: { status: 'sent', at: '2026-09-20T16:00:00Z', external_id: 'abc1234' } };
    return d;
  };

  it('filters on the issue number (4.11), so a crowded topic cannot hide it', async () => {
    const d = sent();
    vi.mocked(librarian.retrieve).mockClear();
    vi.mocked(librarian.retrieve).mockResolvedValueOnce([{ issue_number: d.issue.number, text: 'its own words' }]);
    const { checks } = await verifyArchive(d);
    expect(vi.mocked(librarian.retrieve).mock.calls[0]![2]).toEqual({ filters: { issueNumber: d.issue.number } });
    expect(checks.find((c) => c.label === 'Retrievable by Thingy')?.ok).toBe(true);
  });

  it('is the only check: the leg sends no text, so nothing is diffed', async () => {
    const d = sent();
    vi.mocked(githubRepo.diff).mockClear();
    vi.mocked(librarian.retrieve).mockResolvedValueOnce([{ issue_number: d.issue.number, text: 'its own words' }]);
    const { checks } = await verifyArchive(d);
    expect(checks.map((c) => c.label)).toEqual(['Retrievable by Thingy']);
    expect(vi.mocked(githubRepo.diff)).not.toHaveBeenCalled();
  });

  it('waits, then fails a day after the archive was told', async () => {
    const d = sent();
    d.sends!.archive!.at = new Date(Date.now() - 60 * 60_000).toISOString();
    vi.mocked(librarian.retrieve).mockResolvedValueOnce([]);
    const early = await verifyArchive(d);
    expect(early.checks[0]!.ok).toBeNull();
    expect(early.recheckMs).toBe(15 * 60_000);
    d.sends!.archive!.at = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    vi.mocked(librarian.retrieve).mockResolvedValueOnce([]);
    const late = await verifyArchive(d);
    expect(late.checks[0]!.ok).toBe(false);
    expect(late.checks[0]!.detail).toContain('Library Round');
  });

  it('an archive never told is a failure, not a wait', async () => {
    const { checks } = await verifyArchive(structuredClone(doc));
    expect(checks).toEqual([expect.objectContaining({ label: 'Retrievable by Thingy', ok: false })]);
  });
});
