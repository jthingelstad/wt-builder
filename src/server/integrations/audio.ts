/**
 * The audio edition, assembled.
 *
 * Text-to-speech through Amazon Polly's generative engine, in the `Matthew`
 * voice for Jamie and `Nate` for Thingy. The script comes from the audio renderer, so every
 * word spoken is a word the renderer chose.
 *
 * Each script block is synthesized on its own and the programme is assembled
 * from the pieces with measured silence between them. The renderer says what
 * kind of boundary each block sits on; `PAUSE` says how long that is. This is
 * what the synthesizer cannot do itself — a blank line in its input is not a
 * pause (WT350, measured 2026-09-21) — and it is what makes the pauses fall
 * where the structure is rather than where a 3,800-character chunk happened
 * to end. Because the pieces are placed by hand, the assembler also knows
 * when every block starts, which is where the chapters and the transcript
 * come from.
 *
 * Pieces are cached by content: regenerating an issue after a wording fix
 * pays for the blocks that changed and nothing else. The cache of record is
 * the CDN bucket (`TTS_STORE_PREFIX`); the directory on this disk is a cache
 * of that, so a lost disk costs time and not money.
 */

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PollyClient, SynthesizeSpeechCommand, type Engine, type VoiceId } from '@aws-sdk/client-polly';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import NodeID3 from 'node-id3';

import type { IssueDoc } from '../../shared/types.ts';
import type { Boundary, Chapter, ScriptBlock, Speaker } from '../../shared/render/audio.ts';
import { pronounce } from '../../shared/render/speech.ts';
import { config } from '../config.ts';
import { CDN_HOST } from './images.ts';
import { buildCover, coverSource, squareArt } from './cover.ts';
import { subjectFor } from '../publish.ts';
import { log } from '../log.ts';

/** Polly's engine. Its name is in every piece's cache key and in `VOICE_ID`. */
export const TTS_ENGINE: Engine = 'generative';
/**
 * Both voices were picked by ear on 2026-12-30, from 23 samples of WT357:
 * "Matthew for my narration and Nate for Thingy". They replaced OpenAI's
 * `tts-1-hd` echo and nova, which every edition before WT358 was read in and
 * which OpenAI shuts down on 2027-01-06 (docs/decisions.md). Nate exists on
 * the generative engine only.
 */
export const TTS_VOICE: VoiceId = 'Matthew';
/** Thingy's voice: the audio edition's different font. Never Jamie's. */
export const THINGY_VOICE: VoiceId = 'Nate';
export const VOICES: Record<Speaker, VoiceId> = { jamie: TTS_VOICE, thingy: THINGY_VOICE };
/** The voice string recorded on the issue. Editions before WT358 say `openai-tts-1-hd:echo+nova`. */
export const VOICE_ID = `polly-${TTS_ENGINE}:${TTS_VOICE}+${THINGY_VOICE}`;

/**
 * Silence between blocks, in seconds, by the boundary the renderer put there.
 * A sentence inside a block keeps the synthesizer's own timing; these are the
 * pauses the synthesizer would not make.
 */
export const PAUSE: Record<Boundary, number> = {
  none: 0,
  section: 1.4,
  lead: 0.6,
  item: 0.9,
  paragraph: 0.5,
  line: 0.7,
};

/**
 * Each piece keeps this much of its own room tone at either end when its
 * leading and trailing silence is trimmed, so a pause is the piece's own
 * quiet plus the inserted silence, not a hard digital cut into nothing.
 */
export const PIECE_HEAD_S = 0.1;
export const PIECE_TAIL_S = 0.15;
/** The synthesizer's own rate; pieces are assembled at it and mastered up. */
const PIECE_RATE = 24000;
/** Synthesis calls in flight at once. Pricing is per character, so this is only latency. */
/**
 * Pieces in flight at once. Three is gentle for a weekly issue; the back
 * catalogue is ~26,000 pieces, and at three abreast that is days. The rate
 * limit answers with 429s, which are retried with a backoff, so the ceiling
 * is the account's, not this number's.
 */
const CONCURRENCY = Math.max(1, Number(process.env.WT_BUILDER_TTS_CONCURRENCY) || 3);

/**
 * Loudness normalization, matching Studio's shipped values. -16 LUFS is the
 * podcast convention, and the two-pass form (measure, then normalize with the
 * measurements) is what makes it linear rather than dynamic — dynamic
 * normalization pumps on speech.
 */
export const LOUDNORM_I = -16.0;
export const LOUDNORM_TP = -1.5;
export const LOUDNORM_LRA = 11.0;
export const LOUDNORM_VERSION = 'v4';
/** Rolls off TTS rumble below the voice. */
export const HIGHPASS_HZ = 80;

export const FINAL_SAMPLE_RATE = 44100;
export const FINAL_CHANNELS = 1;
export const FINAL_BITRATE = '192k';

const ID3 = {
  artist: 'Jamie Thingelstad',
  album: 'The Weekly Thing',
  album_artist: 'Jamie Thingelstad',
  genre: 'Technology',
  comment:
    'AI-generated audio version of The Weekly Thing newsletter. weekly.thingelstad.com',
};

/**
 * What the assembler needs to know about the issue it is rendering, and
 * nothing else. An issue authored here supplies it from its document
 * (`episodeOf`); the back catalogue supplies it from the archive's front
 * matter, since those issues were never authored here.
 */
export interface Episode {
  /** The issue number, or `140-special` for the one midweek special. */
  number: number | string;
  /** The ID3 title: `WT350 — Builders Puzzlers And Agents`. */
  title: string;
  /** The issue's date, ISO, for the ID3 date. */
  date: string;
  /** The picture the cover is cut from; null means the show art. */
  coverSource: string | null;
}

export function episodeOf(doc: IssueDoc): Episode {
  return {
    number: doc.issue.number,
    title: subjectFor(doc),
    date: doc.issue.publication_date,
    coverSource: coverSource(doc),
  };
}

/** The per-issue ID3 tags, built from what the issue already knows. */
export function id3Tags(episode: Episode): Record<string, string> {
  return {
    title: episode.title,
    artist: ID3.artist,
    album: ID3.album,
    album_artist: ID3.album_artist,
    date: episode.date,
    genre: ID3.genre,
    track: String(episode.number),
    comment: ID3.comment,
  };
}

/** What one Polly call may be asked to say, in billed characters. */
export const SPEAK_LIMIT = 3000;

/**
 * The text in parts one call can say, broken after a sentence where there is
 * one and at a space where there is not. A block is a paragraph and almost
 * never this long; the longest in the archive is 3,299 characters (WT13).
 */
export function speakParts(text: string, limit = SPEAK_LIMIT): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const head = rest.slice(0, limit);
    const sentence = Math.max(...[...head.matchAll(/[.!?]["'”’)]*(?=\s)/g)].map((m) => m.index + m[0].length), 0);
    const cut = sentence || head.lastIndexOf(' ');
    const at = cut > 0 ? cut : limit;
    parts.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

let pollyClient: PollyClient | undefined;
const polly = () => (pollyClient ??= new PollyClient({ region: config.awsRegion }));

export interface SpeakOptions {
  voice?: string;
  engine?: Engine;
}

/**
 * Say the text, as mp3. Signed with the AWS identity in .env, as the CDN
 * writes are; it needs `polly:SynthesizeSpeech`. A long text is several calls
 * whose mp3 streams are joined end to end, which is a valid mp3 stream.
 */
export async function speak(
  text: string, opts: SpeakOptions = {}, client: Pick<PollyClient, 'send'> = polly(),
): Promise<Buffer> {
  const audio: Buffer[] = [];
  for (const part of speakParts(text)) {
    try {
      const res = await client.send(
        new SynthesizeSpeechCommand({
          Text: part,
          VoiceId: (opts.voice ?? TTS_VOICE) as VoiceId,
          Engine: opts.engine ?? TTS_ENGINE,
          OutputFormat: 'mp3',
          SampleRate: String(PIECE_RATE),
        }),
        { abortSignal: AbortSignal.timeout(180_000) },
      );
      audio.push(Buffer.from(await res.AudioStream!.transformToByteArray()));
    } catch (err) {
      throw speechError(err);
    }
  }
  return Buffer.concat(audio);
}

/**
 * Polly's failure with the `status` `speakCached` decides a retry by. Polly
 * answers a rate limit with a 400 named ThrottlingException, so the name is
 * read before the number. The error's own name stays: a timeout is known by it.
 */
function speechError(err: unknown): Error {
  const e = err as Error & { code?: string; $metadata?: { httpStatusCode?: number } };
  const status = /Throttl|TooManyRequests/.test(e.name) ? 429 : e.$metadata?.httpStatusCode;
  const said = [e.message, e.code].filter(Boolean).join(' ');
  const out = new Error(`Polly speech failed: ${e.name}: ${said.slice(0, 300)}`, { cause: err });
  out.name = e.name;
  return Object.assign(out, { status });
}

/** The cache key: what is said, by whom, how. Anything else about the run is not the piece. */
export function pieceKey(text: string, voice: string, engine: string = TTS_ENGINE): string {
  return createHash('sha256').update(`polly-${engine}|${voice}|${text}`).digest('hex').slice(0, 32);
}

/**
 * Where every spoken piece lives for good: the CDN bucket, one prefix, each
 * piece under its key. Synthesis is the only paid step in the audio edition,
 * and until 2026-09-22 its output lived only in `data/tts-cache/` on one Mac,
 * outside every backup. A new piece is put here before it takes its place in
 * the local cache (`speakCached`), so a piece cached since then is a piece in
 * the store; the local directory
 * is a cache of the store and can be emptied at any time. Public like the
 * rest of the bucket, unenumerable like the rest of the bucket, and each is a
 * fragment of a transcript that is already published.
 */
export const TTS_STORE_PREFIX = 'weekly-thing/tts';

let storeClient: S3Client | undefined;
const store = () => (storeClient ??= new S3Client({ region: config.awsRegion }));

/** The stored piece, or null when it has never been said. */
async function storedPiece(key: string): Promise<Buffer | null> {
  try {
    const res = await store().send(new GetObjectCommand({ Bucket: CDN_HOST, Key: key }));
    return Buffer.from(await res.Body!.transformToByteArray());
  } catch (err) {
    if ((err as { name?: string }).name === 'NoSuchKey') return null;
    throw err;
  }
}

/** Put a new piece in the store. A dropped connection gets two more goes before the run fails. */
async function storePiece(key: string, audio: Buffer): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await store().send(new PutObjectCommand({ Bucket: CDN_HOST, Key: key, Body: audio, ContentType: 'audio/mpeg' }));
      return;
    } catch (err) {
      if (attempt >= 2) throw err;
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }
}

/** What `speakCached` reaches outside itself for; a test hands it stand-ins. */
export interface PieceDeps {
  speak: (text: string, voice: string) => Promise<Buffer>;
  /** The piece's peak in dB; at or under `SILENT_DB` it is silence. */
  peak: (path: string) => Promise<number>;
  stored: (key: string) => Promise<Buffer | null>;
  put: (key: string, audio: Buffer) => Promise<void>;
  /** Wait before another go at the synthesizer. */
  wait: (ms: number) => Promise<void>;
}

const PIECE_DEPS: PieceDeps = {
  speak: (text, voice) => speak(text, { voice }),
  peak: (path) => peakDb(path),
  stored: storedPiece,
  put: storePiece,
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/**
 * Speak one block: from the local cache, else from the store, else from the
 * synthesizer — and into the store and the cache when it is new. Rate limits
 * are retried with a backoff; anything else is the caller's failure.
 *
 * A piece is at its cache path only whole and only once the store has it.
 * The bytes go to a temporary name beside it and are renamed in, so a
 * restart mid-write (every deploy restarts the service) leaves a stray
 * `.tmp`, never a clipped mp3 that the next run would take for a hit. A new
 * piece is put in the store before the rename: when the upload fails the
 * run fails with nothing cached, and the next run says the piece and
 * uploads it again, where a local-only piece would never have been uploaded.
 */
export async function speakCached(
  text: string, voice: string, cacheDir: string, deps: PieceDeps = PIECE_DEPS,
): Promise<{ path: string; fresh: boolean; silent?: boolean }> {
  const name = `${pieceKey(text, voice)}.mp3`;
  const path = join(cacheDir, name);
  const key = `${TTS_STORE_PREFIX}/${name}`;
  // Its own name per call: the same words can be two blocks spoken at once.
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    // A hit is only a hit if it has sound in it: a silent piece stored before
    // this check existed is spoken again, not served.
    if (existsSync(path) && (await deps.peak(path)) > SILENT_DB) return { path, fresh: false };
    const stored = await deps.stored(key);
    if (stored) {
      await writeFile(tmp, stored);
      if ((await deps.peak(tmp)) > SILENT_DB) {
        await rename(tmp, path);
        return { path, fresh: false };
      }
    }
    let attempt = 0;
    let silent = 0;
    for (;;) {
      let audio: Buffer;
      try {
        audio = await deps.speak(text, voice);
      } catch (err) {
        // Worth another go: the rate limit, the service's own errors, a call
        // that ran past its timeout, and the connection dropping under it
        // (named in the message). A 4xx is the text's problem, not the run's.
        const status = (err as { status?: number }).status;
        const errName = (err as { name?: string }).name;
        const transient =
          status === 429 || (status !== undefined && status >= 500) ||
          errName === 'TimeoutError' || errName === 'AbortError' ||
          (status === undefined && /fetch failed|socket hang up|ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN/.test(String((err as Error).message)));
        if (transient && attempt < 5) {
          await deps.wait(1000 * 2 ** attempt);
          attempt += 1;
          continue;
        }
        throw err;
      }
      await writeFile(tmp, audio);
      if ((await deps.peak(tmp)) <= SILENT_DB) {
        // Silence is not what was asked for. Ask again; the synthesizer is
        // not deterministic. Three silences in a row is a real failure: the
        // caller gets the silent piece to weld or report, and it is never
        // stored, so the next run asks again.
        silent += 1;
        if (silent >= 3) {
          await rename(tmp, path);
          return { path, fresh: true, silent: true };
        }
        continue;
      }
      await deps.put(key, audio);
      await rename(tmp, path);
      return { path, fresh: true };
    }
  } finally {
    await rm(tmp, { force: true });
  }
}

/**
 * Run `fn` over `items` with at most `limit` in flight, preserving order.
 * `tick`, when given, hears how many have finished after each one does.
 */
async function mapLimit<T, R>(
  items: T[], limit: number, fn: (item: T, i: number) => Promise<R>, tick?: (done: number) => void,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let finished = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!, i);
      tick?.(++finished);
    }
  });
  await Promise.all(workers);
  return out;
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    proc.stdout.on('data', (d) => (out += d));
    proc.stderr.on('data', (d) => (err += d));
    proc.on('error', reject);
    proc.on('close', (code) =>
      code === 0 ? resolve(out.trim()) : reject(new Error(`${cmd} exited ${code}: ${err.slice(-400)}`)),
    );
  });
}

/** Exact duration, for placing pieces; the rounded one is for the feed. */
async function durationExact(path: string): Promise<number> {
  const out = await run('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    path,
  ]);
  return Number(out);
}

export async function durationSeconds(path: string): Promise<number> {
  return Math.round(await durationExact(path));
}

/**
 * Below this peak a piece is silence. OpenAI's tts-1-hd sometimes returned a third of
 * a second of nothing for a one-word block ("Supabase." at -54 dB, WT150,
 * 2026-09-22); speech peaks well above -20 dB.
 */
export const SILENT_DB = -40;

/** The piece's loudest moment, in dBFS. */
async function peakDb(path: string): Promise<number> {
  const err = await runCapturingStderr('ffmpeg', ['-hide_banner', '-nostats', '-i', path, '-af', 'volumedetect', '-f', 'null', '-']);
  const m = /max_volume:\s*(-?[\d.]+) dB/.exec(err);
  return m ? Number(m[1]) : Number.NEGATIVE_INFINITY;
}

/** A chapter with the second it starts at. */
export interface TimedChapter extends Chapter {
  start: number;
}

export interface AudioResult {
  url: string;
  bytes: number;
  durationSeconds: number;
  voice: string;
  /** Blocks synthesized, and how many of them were not already in the cache. */
  pieces: number;
  synthesized: number;
  loudnormVersion: string;
  coverUrl: string;
  coverSource: string;
  chaptersUrl: string;
  transcriptUrl: string;
  chapters: TimedChapter[];
}

interface LoudnormMeasurement {
  input_i: string;
  input_tp: string;
  input_lra: string;
  input_thresh: string;
  target_offset: string;
}

/**
 * Pass one: measure. loudnorm prints its measurements as JSON on stderr, which
 * pass two consumes so the correction is linear — a single-pass loudnorm is
 * dynamic and audibly pumps on speech.
 */
async function measureLoudness(path: string): Promise<LoudnormMeasurement> {
  const stderr = await runCapturingStderr('ffmpeg', [
    '-hide_banner', '-nostats', '-i', path,
    '-af', `loudnorm=I=${LOUDNORM_I}:TP=${LOUDNORM_TP}:LRA=${LOUDNORM_LRA}:print_format=json`,
    '-f', 'null', '-',
  ]);

  const start = stderr.lastIndexOf('{');
  const end = stderr.lastIndexOf('}');
  if (start < 0 || end < start) {
    throw new Error('could not parse loudnorm measurements from ffmpeg');
  }
  const parsed = JSON.parse(stderr.slice(start, end + 1)) as Partial<LoudnormMeasurement>;

  const required = ['input_i', 'input_tp', 'input_lra', 'input_thresh', 'target_offset'] as const;
  const missing = required.filter((k) => parsed[k] === undefined);
  if (missing.length) {
    throw new Error(`loudnorm measurements missing: ${missing.join(', ')}`);
  }
  return parsed as LoudnormMeasurement;
}

function runCapturingStderr(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    proc.stderr.on('data', (d) => (err += d));
    proc.on('error', reject);
    // loudnorm's measurement pass writes to a null muxer; a non-zero exit is a
    // real failure, but the measurements we want are on stderr either way.
    proc.on('close', (code) =>
      code === 0 ? resolve(err) : reject(new Error(`${cmd} exited ${code}: ${err.slice(-400)}`)),
    );
  });
}

/** A concat-demuxer list: one `file` line per path, single quotes escaped. */
function concatList(paths: string[]): string {
  return paths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n');
}

/** `hh:mm:ss.mmm`, the WebVTT clock. */
export function vttClock(seconds: number): string {
  const ms = Math.round(seconds * 1000);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
}

/** A placed block: where it starts and ends in the programme. */
export interface PlacedBlock {
  block: ScriptBlock;
  start: number;
  end: number;
}

/**
 * The transcript, as WebVTT: one cue per block, the speaker named, so
 * Thingy's words are attributed in the transcript as they are in the voice.
 * Cue text is markup to a player: a `<` always opens a tag and an `&` starts
 * a character reference. So cue text carries the standard escapes, `&amp;`,
 * `&lt;` and `&gt;`, which also keeps `-->` off the timing line (review
 * 2026-09-27 §3). The site's transcript panel decodes them before it sets
 * each cue as text (weekly.thingelstad.com issue.njk; Jamie, 2026-09-29 —
 * until then `<` was written as a lookalike `‹` because the panel did not).
 */
export function transcriptVtt(placed: PlacedBlock[]): string {
  const cues = placed.map(({ block, start, end }) => {
    const who = block.speaker === 'thingy' ? 'Thingy' : 'Jamie';
    const text = block.text
      .replace(/\s*\n\s*/g, ' ')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    return `${vttClock(start)} --> ${vttClock(end)}\n<v ${who}>${text}`;
  });
  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}

/** The chapters, from the blocks that begin one, timed by where they landed. */
export function chaptersOf(placed: PlacedBlock[]): TimedChapter[] {
  return placed
    .filter((p) => p.block.chapter)
    .map((p) => ({ ...p.block.chapter!, start: Math.round(p.start * 1000) / 1000 }));
}

/** Podcasting 2.0 chapters — the form the players that show links read. */
export function chaptersJson(chapters: TimedChapter[]): string {
  return JSON.stringify({
    version: '1.2.0',
    chapters: chapters.map((c) => ({
      startTime: c.start,
      title: c.title,
      ...(c.url ? { url: c.url } : {}),
      ...(c.image ? { img: c.image } : {}),
    })),
  }, null, 2) + '\n';
}

/** ffmetadata escaping: `=`, `;`, `#`, `\` and newline are special. */
function ffEscape(s: string): string {
  return s.replace(/[\\=;#\n]/g, (c) => (c === '\n' ? '\\\n' : `\\${c}`));
}

/** The ID3 tags as an ffmetadata file for the final encode. Chapters are written after it, see `id3Chapters`. */
export function ffMetadata(tags: Record<string, string>): string {
  const lines = [';FFMETADATA1'];
  for (const [k, v] of Object.entries(tags)) lines.push(`${k}=${ffEscape(v)}`);
  return lines.join('\n') + '\n';
}

/**
 * The chapters as ID3v2 CHAP frames with a CTOC, each carrying its title,
 * its URL as a WXXX subframe, and its art as an APIC subframe. ffmpeg writes
 * titles alone, and Overcast reads chapters from the file rather than the
 * feed's JSON — so the link (its chain icon) and the picture have to be in
 * here for Overcast to show them at all (2026-09-21). `art` is keyed by the
 * chapter's image URL.
 */
export function id3Chapters(chapters: TimedChapter[], art: Map<string, Buffer>, totalSeconds: number): {
  chapter: NonNullable<NodeID3.Tags['chapter']>;
  tableOfContents: NonNullable<NodeID3.Tags['tableOfContents']>;
} {
  const chapter: NonNullable<NodeID3.Tags['chapter']> = [];
  chapters.forEach((c, i) => {
    const end = chapters[i + 1]?.start ?? totalSeconds;
    if (end <= c.start) return;
    const image = c.image ? art.get(c.image) : undefined;
    chapter.push({
      elementID: `chp${i}`,
      startTimeMs: Math.round(c.start * 1000),
      endTimeMs: Math.round(end * 1000),
      tags: {
        title: c.title,
        ...(c.url ? { userDefinedUrl: [{ description: 'chapter url', url: c.url }] } : {}),
        ...(image ? { image: { mime: 'image/jpeg', type: { id: 0 }, description: c.title, imageBuffer: image } } : {}),
      },
    });
  });
  return {
    chapter,
    tableOfContents: [{ elementID: 'toc', isOrdered: true, elements: chapter.map((c) => c.elementID) }],
  };
}

/**
 * Synthesize every block, place the pieces with their pauses, gain-match the
 * voices, master, tag, chapter, embed the cover, write the transcript, and
 * upload all three under a content-addressed name. The files live only on
 * the CDN.
 *
 * The name carries a hash of the mp3: the CDN serves these immutable for a
 * year, so a regenerated issue must be a new object, and the page and feed
 * move to it when the website leg re-sends.
 */
/**
 * Where a render is, for the Send view's podcast card: one step at a time,
 * with a count when the step has one. Synthesis is minutes of a spinner
 * otherwise (Jamie, 2026-10-10: "you just have to wait with no idea what is
 * happening"). `cached` counts pieces said before, which cost nothing.
 */
export interface AudioProgress {
  step: string;
  done?: number;
  total?: number;
  cached?: number;
}

export async function renderAudio(
  episode: Episode,
  script: ScriptBlock[],
  opts: {
    /** Hears each step as it starts, and each count as it moves. */
    onProgress?: (p: AudioProgress) => void;
    /** Write the three files here instead of the CDN — a dry run that costs only the synthesis. */
    localOut?: string;
    /**
     * Whether the landscape banner is uploaded as the issue's cover. On by
     * default for an issue being published; off for the back catalogue, whose
     * covers are already on the CDN and must not be replaced by a re-cut.
     */
    banner?: boolean;
  } = {},
): Promise<AudioResult> {
  const issueNumber = episode.number;
  let blocks = script;
  if (!blocks.length) throw new Error('the audio script is empty');

  for (const tool of ['ffmpeg', 'ffprobe']) {
    // Spawned processes inherit a minimal PATH under launchd; fail loudly here
    // rather than half-way through a paid synthesis run.
    await run(tool, ['-version']).catch(() => {
      throw new Error(`${tool} is required for audio and was not found on PATH`);
    });
  }

  const say = (p: AudioProgress) => { try { opts.onProgress?.(p); } catch { /* progress never fails a render */ } };

  // Build the cover before paying for synthesis: a missing cover should fail
  // the send cheaply, not after a hundred TTS calls.
  say({ step: 'Building the cover' });
  const cover = await buildCover(episode, { upload: !opts.localOut && opts.banner !== false });

  await mkdir(config.ttsCacheDir, { recursive: true });
  const work = await mkdtemp(join(tmpdir(), `wt-audio-${issueNumber}-`));
  try {
    const coverPath = join(work, 'cover.jpg');
    await writeFile(coverPath, cover.square);

    // 1. Speech, one piece per block, from the cache where it has been said.
    let cached = 0;
    say({ step: 'Speaking the script', done: 0, total: blocks.length, cached });
    let spoken = await mapLimit(blocks, CONCURRENCY, async (b) => {
      const piece = await speakCached(pronounce(b.text), VOICES[b.speaker ?? 'jamie'], config.ttsCacheDir);
      if (!piece.fresh) cached++;
      return piece;
    }, (done) => say({ step: 'Speaking the script', done, total: blocks.length, cached }));
    let synthesized = spoken.filter((s) => s.fresh).length;

    // A terse block — a one-word subheading, "DuckDB." — comes back from
    // some synthesizers as silence (OpenAI's tts-1-hd, more often than not),
    // and stays silent on retry.
    // Every word is still said: the block is welded onto the one after it
    // and the two are spoken as one piece, on the first's boundary, under
    // the first's chapter. The transcript then says exactly what was heard.
    for (let i = spoken.length - 1; i >= 0; i -= 1) {
      if (!spoken[i]!.silent) continue;
      const next = blocks[i + 1];
      if (!next || (next.speaker ?? 'jamie') !== (blocks[i]!.speaker ?? 'jamie')) {
        throw new Error(`the synthesizer returned silence for ${JSON.stringify(blocks[i]!.text)} and there is no block to weld it to`);
      }
      const welded: ScriptBlock = { ...next, text: `${blocks[i]!.text} ${next.text}`, pauseBefore: blocks[i]!.pauseBefore, chapter: blocks[i]!.chapter ?? next.chapter };
      const piece = await speakCached(pronounce(welded.text), VOICES[welded.speaker ?? 'jamie'], config.ttsCacheDir);
      if (piece.silent) throw new Error(`the synthesizer returned silence for ${JSON.stringify(welded.text)}`);
      blocks = [...blocks.slice(0, i), welded, ...blocks.slice(i + 2)];
      spoken = [...spoken.slice(0, i), piece, ...spoken.slice(i + 2)];
      synthesized += piece.fresh ? 1 : 0;
      log.warn(`[audio] silent piece welded onto the next: ${JSON.stringify(welded.text.slice(0, 60))}`);
    }

    // 2. Each piece to PCM at the synthesizer's rate, its own dead air
    //    trimmed to a small margin so the pauses are the ones placed below.
    const trim =
      `silenceremove=start_periods=1:start_threshold=-50dB:start_silence=${PIECE_HEAD_S},` +
      `areverse,silenceremove=start_periods=1:start_threshold=-50dB:start_silence=${PIECE_TAIL_S},areverse`;
    say({ step: 'Trimming each piece', done: 0, total: spoken.length });
    const pieces = await mapLimit(spoken, 4, async (s, i) => {
      const path = join(work, `piece-${String(i).padStart(3, '0')}.wav`);
      await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', s.path,
        '-af', trim, '-ar', String(PIECE_RATE), '-ac', '1', '-c:a', 'pcm_s16le', path]);
      return path;
    }, (done) => say({ step: 'Trimming each piece', done, total: spoken.length }));

    // 3. Gain-match Thingy to Jamie. The final loudnorm is linear, so a level
    //    difference between the two voices would survive it.
    const bySpeaker = (who: Speaker) => pieces.filter((_, i) => (blocks[i]!.speaker ?? 'jamie') === who);
    if (bySpeaker('thingy').length) {
      say({ step: "Matching Thingy's level to Jamie's" });
      const level = async (who: Speaker) => {
        const list = join(work, `${who}.txt`);
        await writeFile(list, concatList(bySpeaker(who)));
        const wav = join(work, `${who}.wav`);
        await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', wav]);
        return Number((await measureLoudness(wav)).input_i);
      };
      const offset = (await level('jamie')) - (await level('thingy'));
      if (Math.abs(offset) >= 0.5) {
        await mapLimit(pieces.map((p, i) => [p, i] as const).filter(([, i]) => blocks[i]!.speaker === 'thingy'), 4,
          async ([p]) => {
            const matched = `${p}.matched.wav`;
            await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', p, '-af', `volume=${offset.toFixed(2)}dB`, matched]);
            await run('mv', [matched, p]);
          });
      }
    }

    // 4. Place: pause, piece, pause, piece. The pauses are files of silence,
    //    one per distinct length, so the concat is a plain list.
    const silences = new Map<number, string>();
    const silence = async (seconds: number) => {
      const have = silences.get(seconds);
      if (have) return have;
      const path = join(work, `silence-${seconds}.wav`);
      await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi',
        '-i', `anullsrc=r=${PIECE_RATE}:cl=mono`, '-t', String(seconds), '-c:a', 'pcm_s16le', path]);
      silences.set(seconds, path);
      return path;
    };
    say({ step: 'Placing the pauses' });
    const durations = await mapLimit(pieces, 4, durationExact);
    // A piece with no measurable duration would put NaN into every start
    // time after it and surface much later as an ID3 integer error (WT150,
    // 2026-09-22). Say which piece, now.
    const unmeasured = durations.findIndex((d) => !Number.isFinite(d) || d <= 0);
    if (unmeasured >= 0) {
      throw new Error(`piece ${unmeasured} has no duration (${durations[unmeasured]}): ${JSON.stringify(blocks[unmeasured]!.text.slice(0, 80))}`);
    }
    const parts: string[] = [];
    const placed: PlacedBlock[] = [];
    let t = 0;
    for (const [i, block] of blocks.entries()) {
      const pause = i === 0 ? 0 : PAUSE[block.pauseBefore];
      if (pause > 0) {
        parts.push(await silence(pause));
        t += pause;
      }
      parts.push(pieces[i]!);
      placed.push({ block, start: t, end: t + durations[i]! });
      t += durations[i]!;
    }
    const listPath = join(work, 'concat.txt');
    await writeFile(listPath, concatList(parts));
    const rawPath = join(work, 'raw.wav');
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', rawPath]);
    const total = await durationExact(rawPath);

    // 5. Master: measure the whole programme, then normalize linearly.
    say({ step: 'Measuring the loudness' });
    const measured = await measureLoudness(rawPath);
    const filter =
      `highpass=f=${HIGHPASS_HZ},` +
      `loudnorm=I=${LOUDNORM_I}:TP=${LOUDNORM_TP}:LRA=${LOUDNORM_LRA}` +
      `:measured_I=${measured.input_i}` +
      `:measured_TP=${measured.input_tp}` +
      `:measured_LRA=${measured.input_lra}` +
      `:measured_thresh=${measured.input_thresh}` +
      `:offset=${measured.target_offset}` +
      `:linear=true:print_format=summary`;

    const chapters = chaptersOf(placed);
    // Chapter art, squared and content-addressed. Each distinct picture is
    // fetched and cropped once, keyed by the source URL; the chapter is
    // pointed at the square once the destination is known.
    const art = new Map<string, { key: string; body: Buffer }>();
    const pictures = new Set(chapters.map((c) => c.image).filter(Boolean)).size;
    if (pictures) say({ step: 'Fetching the chapter art', done: 0, total: pictures });
    for (const c of chapters) {
      if (!c.image) continue;
      let have = art.get(c.image);
      if (!have) {
        const res = await fetch(c.image, { signal: AbortSignal.timeout(60_000) });
        if (!res.ok) throw new Error(`chapter art ${c.image}: ${res.status}`);
        const squared = await squareArt(Buffer.from(await res.arrayBuffer()));
        const hash = createHash('sha256').update(squared).digest('hex').slice(0, 12);
        have = { key: `weekly-thing/${issueNumber}/chapters/${hash}.jpg`, body: squared };
        art.set(c.image, have);
        say({ step: 'Fetching the chapter art', done: art.size, total: pictures });
      }
    }
    const metaPath = join(work, 'metadata.txt');
    await writeFile(metaPath, ffMetadata(id3Tags(episode)));

    const outPath = join(work, `weekly-thing-${issueNumber}.mp3`);
    say({ step: 'Mastering the mp3' });
    await run('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', rawPath,
      '-i', coverPath,
      '-i', metaPath,
      '-map', '0:a', '-map', '1:v',
      '-map_metadata', '2',
      '-c:v', 'copy', '-disposition:v', 'attached_pic',
      '-af', filter,
      '-ar', String(FINAL_SAMPLE_RATE),
      '-ac', String(FINAL_CHANNELS),
      '-c:a', 'libmp3lame',
      '-b:a', FINAL_BITRATE,
      '-write_xing', '1',
      '-id3v2_version', '3',
      '-metadata:s:v', 'title=Album cover', '-metadata:s:v', 'comment=Cover (front)',
      outPath,
    ]);

    let href = (key: string) => `https://${CDN_HOST}/${key}`;
    if (opts.localOut) {
      await mkdir(opts.localOut, { recursive: true });
      href = (key: string) => `file://${join(opts.localOut!, key.split('/').pop()!)}`;
    }
    const artByUrl = new Map<string, Buffer>();
    for (const c of chapters) {
      if (!c.image) continue;
      const a = art.get(c.image)!;
      c.image = href(a.key);
      artByUrl.set(c.image, a.body);
    }
    say({ step: 'Writing the chapters into the file' });
    // The chapters into the file itself, links and art included. node-id3
    // merges with the tags and cover ffmpeg wrote.
    const written = NodeID3.update(id3Chapters(chapters, artByUrl, total), outPath);
    if (written !== true) throw new Error(`writing ID3 chapters failed: ${String(written)}`);

    const body = await readFile(outPath);
    const seconds = await durationSeconds(outPath);
    const transcript = transcriptVtt(placed);
    const chaptersFile = chaptersJson(chapters);
    // The name stands for all three files: a chapter list that changes under
    // an unchanged mp3 (2026-09-21, the art went square) must be a new name
    // too, or the CDN keeps serving the old list for a year.
    const stamp = createHash('sha256').update(body).update(chaptersFile).update(transcript).digest('hex').slice(0, 8);
    const base = `weekly-thing/${issueNumber}/weekly-thing-${issueNumber}-${stamp}`;

    if (opts.localOut) {
      const name = base.split('/').pop()!;
      await writeFile(join(opts.localOut, `${name}.mp3`), body);
      await writeFile(join(opts.localOut, `${name}.chapters.json`), chaptersFile);
      await writeFile(join(opts.localOut, `${name}.vtt`), transcript);
      for (const a of art.values()) await writeFile(join(opts.localOut, a.key.split('/').pop()!), a.body);
    } else {
      const s3 = new S3Client({ region: config.awsRegion });
      const put = (key: string, Body: Buffer | string, ContentType: string) =>
        s3.send(new PutObjectCommand({
          Bucket: CDN_HOST, Key: key, Body, ContentType,
          CacheControl: 'public, max-age=31536000, immutable',
        }));
      const files = art.size + 3;
      let sent = 0;
      const upload = async (key: string, Body: Buffer | string, ContentType: string) => {
        say({ step: 'Uploading to the CDN', done: sent, total: files });
        await put(key, Body, ContentType);
        sent++;
      };
      for (const a of art.values()) await upload(a.key, a.body, 'image/jpeg');
      await upload(`${base}.mp3`, body, 'audio/mpeg');
      await upload(`${base}.chapters.json`, chaptersFile, 'application/json+chapters');
      await upload(`${base}.vtt`, transcript, 'text/vtt');
    }

    return {
      url: href(`${base}.mp3`),
      bytes: body.length,
      durationSeconds: seconds,
      voice: VOICE_ID,
      pieces: blocks.length,
      synthesized,
      loudnormVersion: LOUDNORM_VERSION,
      coverUrl: cover.bannerUrl,
      coverSource: cover.source,
      chaptersUrl: href(`${base}.chapters.json`),
      transcriptUrl: href(`${base}.vtt`),
      chapters,
    };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
