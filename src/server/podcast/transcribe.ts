/**
 * The mastered mp3 → a transcript draft, in Another's contract shape: plain
 * text, paragraphs on blank lines.
 *
 * OpenAI's gpt-transcribe, which hears the words best but returns no
 * timings (whisper-1 did; it shuts down on 2027-02-26). So the pauses come
 * from the audio: ffmpeg finds them, the recording is cut in the middle of
 * each, and every stretch is transcribed on its own and is a paragraph.
 * That is what makes a published transcript readable, and no cut lands in a
 * word. The service drafts; Jamie reads it through, and the send ships
 * whatever the field says then.
 */

import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { credentials } from '../config.ts';
import type { EpisodeDoc } from '../../shared/podcast/types.ts';
import { measuredSeconds } from './master.ts';

export const MODEL = 'gpt-transcribe';
/** A pause this long starts a new paragraph. */
export const PARAGRAPH_PAUSE = 0.8;
/** Quieter than this is a pause. Fixed, because the master is always at -16 LUFS. */
export const PAUSE_DB = -35;
/** The longest one call hears: ~10 MB at the mastered 128k, under the API's 25 MB. */
export const MAX_STRETCH = 600;
/** A paragraph past this many characters breaks at its next sentence end. */
export const LONG_PARAGRAPH = 700;
const CONCURRENCY = 4;

/** Seconds from the start of the whole recording. */
export interface Span {
  start: number;
  end: number;
}

/** The pauses in ffmpeg's `silencedetect` log. One still open at the end has no end line. */
export function pausesIn(log: string, duration: number): Span[] {
  const out: Span[] = [];
  let start: number | null = null;
  for (const m of log.matchAll(/silence_(start|end): (-?[\d.]+)/g)) {
    if (m[1] === 'start') start = Math.max(0, Number(m[2]));
    else if (start !== null) { out.push({ start, end: Number(m[2]) }); start = null; }
  }
  if (start !== null) out.push({ start, end: duration });
  return out;
}

/**
 * The recording as stretches of speech, cut in the middle of each pause. The
 * quiet before the first word and after the last is dropped: a model given
 * only silence can make words up. A stretch longer than one call may hear is
 * cut evenly, pause or not.
 */
export function stretches(pauses: Span[], duration: number, max = MAX_STRETCH): Span[] {
  const cuts = [0];
  let end = duration;
  for (const p of pauses) {
    if (p.start <= 0.05) cuts[0] = Math.max(0, p.end - 0.2);
    else if (p.end >= duration - 0.05) end = Math.min(duration, p.start + 0.2);
    else cuts.push((p.start + p.end) / 2);
  }
  cuts.push(end);
  const out: Span[] = [];
  for (let i = 1; i < cuts.length; i += 1) {
    const [from, to] = [cuts[i - 1]!, cuts[i]!];
    if (to <= from) continue;
    const parts = Math.ceil((to - from) / max);
    for (let k = 0; k < parts; k += 1) {
      out.push({ start: from + ((to - from) * k) / parts, end: from + ((to - from) * (k + 1)) / parts });
    }
  }
  return out;
}

/**
 * Each stretch's words as a paragraph, a long one broken at sentence ends.
 * One or two words before a pause ("So.") open the paragraph after it.
 */
export function paragraphs(texts: string[], long = LONG_PARAGRAPH): string {
  const out: string[] = [];
  let lead = '';
  for (const text of texts) {
    const words = `${lead} ${text}`.replace(/\s+/g, ' ').trim();
    lead = '';
    let current = '';
    for (const sentence of words.split(/(?<=[.!?…]["'”’)]*) /)) {
      current = current ? `${current} ${sentence}` : sentence;
      if (current.length > long) { out.push(current); current = ''; }
    }
    if (current.split(' ').length < 3) lead = current;
    else out.push(current);
  }
  if (lead) out.push(lead);
  return out.join('\n\n');
}

/** What the model is told beforehand, so the names come out right. */
export interface Hints {
  prompt: string;
  keywords: string[];
}

/** The names every episode may say. */
const NAMES = ['Jamie Thingelstad', 'Another Thing', 'The Weekly Thing', 'Thingy'];

/** From what Jamie typed about the episode: its title, summary, outline and links. */
export function hintsFor(doc: EpisodeDoc): Hints {
  const lines = [
    'Another Thing, a podcast by Jamie Thingelstad, who speaks alone.',
    doc.episode.title && `Episode: ${doc.episode.title}.`,
    doc.episode.summary,
    ...doc.segments.map((s) => s.title),
  ];
  const links = doc.segments.flatMap((s) => s.links.map((l) => l.text.trim())).filter((t) => t && t.length <= 60);
  return {
    prompt: lines.filter(Boolean).join('\n').slice(0, 2000),
    keywords: [...new Set([...NAMES, ...links])].slice(0, 50),
  };
}

/** Resolves to stderr: where ffmpeg writes what `silencedetect` found. */
export function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    proc.stderr.on('data', (d) => (err += d));
    proc.on('error', reject);
    proc.on('close', (code) => (code === 0 ? resolve(err) : reject(new Error(`${cmd} exited ${code}: ${err.slice(-300)}`))));
  });
}

/** One stretch's words. The rate limit and the service's own errors get two more goes. */
async function hear(bytes: Buffer, hints: Hints): Promise<string> {
  for (let attempt = 0; ; attempt += 1) {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bytes)], { type: 'audio/mpeg' }), 'stretch.mp3');
    form.append('model', MODEL);
    form.append('response_format', 'json');
    form.append('prompt', hints.prompt);
    for (const k of hints.keywords) form.append('keywords[]', k);
    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${credentials.openaiKey}` },
      body: form,
      signal: AbortSignal.timeout(300_000),
    });
    if (res.ok) return ((await res.json()) as { text?: string }).text ?? '';
    const detail = (await res.text()).slice(0, 300);
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      continue;
    }
    throw new Error(`transcription failed: ${res.status} ${res.statusText} ${detail}`);
  }
}

/** Transcribe a mastered mp3 into contract-shaped paragraphs. */
export async function transcribe(mp3Path: string, hints: Hints): Promise<string> {
  if (!credentials.openaiKey) throw new Error('OPENAI_API_KEY is not configured — transcription needs it');
  // To the fraction: a rounded length would cut the last word off.
  const seconds = await measuredSeconds(mp3Path);
  const log = await run('ffmpeg', [
    '-hide_banner', '-nostats', '-i', mp3Path,
    '-map', '0:a', '-af', `silencedetect=noise=${PAUSE_DB}dB:d=${PARAGRAPH_PAUSE}`, '-f', 'null', '-',
  ]);
  const spans = stretches(pausesIn(log, seconds), seconds);
  const work = await mkdtemp(join(tmpdir(), 'wt-episode-transcribe-'));
  try {
    const texts: string[] = new Array(spans.length).fill('');
    let next = 0;
    let failed = false;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, spans.length) }, async () => {
      while (!failed && next < spans.length) {
        const i = next++;
        const { start, end } = spans[i]!;
        const part = join(work, `${i}.mp3`);
        try {
          await run('ffmpeg', [
            '-hide_banner', '-loglevel', 'error', '-ss', start.toFixed(3), '-t', (end - start).toFixed(3),
            '-i', mp3Path, '-map', '0:a', '-c', 'copy', part,
          ]);
          texts[i] = await hear(await readFile(part), hints);
        } catch (err) {
          failed = true;
          throw err;
        }
      }
    }));
    return paragraphs(texts);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
