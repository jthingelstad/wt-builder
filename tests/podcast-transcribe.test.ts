/**
 * The transcript draft: where the recording is cut, how the words become
 * paragraphs, and what is asked of the model. The last part runs ffmpeg on a
 * generated recording (skipped where it is not installed, as on CI) with the
 * service stubbed.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { credentials } from '../src/server/config.ts';
import { hintsFor, MODEL, paragraphs, pausesIn, stretches, transcribe } from '../src/server/podcast/transcribe.ts';
import type { EpisodeDoc } from '../src/shared/podcast/types.ts';

const present = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;

describe('the pauses', () => {
  it('reads ffmpeg\'s log, and closes a pause the recording ends in', () => {
    const log = [
      '[silencedetect @ 0x1] silence_start: -0.01',
      '[silencedetect @ 0x1] silence_end: 0.9 | silence_duration: 0.91',
      '[silencedetect @ 0x1] silence_start: 12.5',
      '[silencedetect @ 0x1] silence_end: 13.5 | silence_duration: 1',
      '[silencedetect @ 0x1] silence_start: 28',
    ].join('\n');
    expect(pausesIn(log, 30)).toEqual([{ start: 0, end: 0.9 }, { start: 12.5, end: 13.5 }, { start: 28, end: 30 }]);
  });

  it('cuts in the middle of each, and drops the quiet at both ends', () => {
    const cut = stretches([{ start: 0, end: 1 }, { start: 12, end: 14 }, { start: 28, end: 30 }], 30);
    expect(cut).toEqual([{ start: 0.8, end: 13 }, { start: 13, end: 28.2 }]);
  });

  it('a recording with no pause is one stretch, cut only when it is too long for a call', () => {
    expect(stretches([], 500)).toEqual([{ start: 0, end: 500 }]);
    expect(stretches([], 1500)).toEqual([{ start: 0, end: 500 }, { start: 500, end: 1000 }, { start: 1000, end: 1500 }]);
  });

  it('a recording that is all silence has nothing to transcribe', () => {
    expect(stretches([{ start: 0, end: 30 }], 30).every((s) => s.end - s.start <= 0.2)).toBe(true);
  });
});

describe('the paragraphs', () => {
  it('one for each stretch, empty ones gone', () => {
    expect(paragraphs(['One is here. ', '', ' Two is\nhere.'])).toBe('One is here.\n\nTwo is here.');
  });

  it('a word before a pause opens the paragraph after it', () => {
    expect(paragraphs(['The first thought.', 'So.', 'The second thought.', 'Bye.'])).toBe('The first thought.\n\nSo. The second thought.\n\nBye.');
  });

  it('so does one left over when a long paragraph breaks', () => {
    expect(paragraphs(['Aaaa bbbb cccc dddd. So.', 'The next thought.'], 10)).toBe('Aaaa bbbb cccc dddd.\n\nSo. The next thought.');
  });

  it('a long one breaks at a sentence end, never inside a sentence', () => {
    const text = 'Aaaa bbbb cccc. "Dddd eeee ffff!" Gggg hhhh iiii? Jjjj 3.5 kkkk.';
    expect(paragraphs([text], 20).split('\n\n')).toEqual(['Aaaa bbbb cccc. "Dddd eeee ffff!"', 'Gggg hhhh iiii? Jjjj 3.5 kkkk.']);
  });
});

const doc = {
  episode: { title: 'Starting', summary: 'Jamie and Carlis talk about beginning.' },
  segments: [{ id: 's1', title: 'Newsletters', cards: [], links: [{ text: 'Buttondown', url: 'https://buttondown.com' }, { text: 'x'.repeat(80), url: 'https://example.com' }] }],
} as unknown as EpisodeDoc;

describe('the hints', () => {
  it('come from the title, summary, outline and links', () => {
    const { prompt, keywords } = hintsFor(doc);
    for (const said of ['Starting', 'Carlis', 'Newsletters']) expect(prompt).toContain(said);
    expect(keywords).toContain('Jamie Thingelstad');
    expect(keywords).toContain('Buttondown');
    expect(keywords.every((k) => k.length <= 60)).toBe(true);
  });
});

describe.runIf(present)('a draft, with the service stubbed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wt-transcribe-test-'));
  const mp3 = join(dir, 'take.mp3');
  const key = credentials.openaiKey;
  afterEach(() => { vi.unstubAllGlobals(); credentials.openaiKey = key; });

  /** Tone, a second and a half of silence, tone: two stretches. */
  function record() {
    const made = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
      "aevalsrc='0.3*sin(440*2*PI*t)*(lt(t,3)+gt(t,4.5))':s=44100:d=8", '-b:a', '128k', mp3], { encoding: 'utf8' });
    expect(made.stderr).toBe('');
  }

  it('sends each stretch with the hints, and keeps them in order', async () => {
    record();
    credentials.openaiKey = 'test';
    const sent: { form: FormData; size: number }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: FormData }) => {
      const size = (init.body.get('file') as File).size;
      sent.push({ form: init.body, size });
      // The first stretch (3.75 s) is smaller than the second (4.25 s), and answers last.
      const first = size < 64_000;
      if (first) await new Promise((r) => setTimeout(r, 30));
      return new Response(JSON.stringify({ text: first ? 'The first stretch.' : 'The second stretch.' }));
    }));
    expect(await transcribe(mp3, hintsFor(doc))).toBe('The first stretch.\n\nThe second stretch.');
    expect(sent).toHaveLength(2);
    expect(sent[0]!.form.get('model')).toBe(MODEL);
    expect(sent[0]!.form.get('prompt')).toContain('Carlis');
    expect(sent[0]!.form.getAll('keywords[]')).toContain('Buttondown');
  });

  it('hears to the very end of a recording whose length is not a whole second', async () => {
    const cut = join(dir, 'cut.mp3');
    spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=220:duration=8.45', '-b:a', '128k', cut]);
    credentials.openaiKey = 'test';
    let size = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: FormData }) => {
      size = (init.body.get('file') as File).size;
      return new Response(JSON.stringify({ text: 'All of it was heard.' }));
    }));
    await transcribe(cut, hintsFor(doc));
    expect(size / 16_000).toBeGreaterThan(8.4);
  });

  it('tries again when the service is busy, and says so when it refuses', async () => {
    record();
    credentials.openaiKey = 'test';
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => (++calls <= 1 ? new Response('busy', { status: 429 }) : new Response(JSON.stringify({ text: 'Heard it fine.' })))));
    expect(await transcribe(mp3, hintsFor(doc))).toBe('Heard it fine.\n\nHeard it fine.');
    expect(calls).toBe(3);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('no such model', { status: 404 })));
    await expect(transcribe(mp3, hintsFor(doc))).rejects.toThrow(/transcription failed: 404.*no such model/);
    rmSync(dir, { recursive: true, force: true });
  });
});
