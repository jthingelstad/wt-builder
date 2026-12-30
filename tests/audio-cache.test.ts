/**
 * The spoken-piece cache. A piece is at its cache path only whole, and only
 * once the store has it: a clipped or local-only piece is used in every
 * later render, while the transcript carries the full text. The synthesizer,
 * the store and the peak measurement are stand-ins, so nothing here needs
 * the network or ffmpeg.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  pieceKey, speak, speakCached, speakParts, SILENT_DB, SPEAK_LIMIT, THINGY_VOICE, TTS_STORE_PREFIX, VOICE_ID, VOICES, type PieceDeps,
} from '../src/server/integrations/audio.ts';

const VOICE = 'Matthew';
const TEXT = 'Hello there.';
const NAME = `${pieceKey(TEXT, VOICE)}.mp3`;
const KEY = `${TTS_STORE_PREFIX}/${NAME}`;
const SOUND = Buffer.from('sound');
const QUIET = Buffer.from('quiet');

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'wtb-tts-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** Stand-ins that record what was asked; a file reading "quiet" measures as silence. */
function deps(over: Partial<PieceDeps> = {}) {
  const calls = { speak: 0, put: [] as string[], waits: 0, tmpSeenAtPut: false, finalSeenAtPut: true };
  const d: PieceDeps = {
    speak: async () => { calls.speak += 1; return SOUND; },
    peak: async (path) => (readFileSync(path).equals(QUIET) ? SILENT_DB - 20 : -3),
    stored: async () => null,
    put: async (key) => {
      calls.put.push(key);
      calls.finalSeenAtPut = existsSync(join(dir, NAME));
      calls.tmpSeenAtPut = readdirSync(dir).some((f) => f.endsWith('.tmp'));
    },
    wait: async () => { calls.waits += 1; },
    ...over,
  };
  return { d, calls };
}

describe('speakCached', () => {
  it('says a new piece, stores it, then puts it at its cache path', async () => {
    const { d, calls } = deps();
    const piece = await speakCached(TEXT, VOICE, dir, d);
    expect(piece).toEqual({ path: join(dir, NAME), fresh: true });
    expect(readFileSync(piece.path).equals(SOUND)).toBe(true);
    expect(calls.put).toEqual([KEY]);
    // The store had it before the cache did.
    expect(calls.tmpSeenAtPut).toBe(true);
    expect(calls.finalSeenAtPut).toBe(false);
    expect(readdirSync(dir)).toEqual([NAME]);
  });

  it('leaves nothing cached when the upload fails, so the next run stores the piece', async () => {
    const failing = deps({ put: async () => { throw new Error('PutObject failed'); } });
    await expect(speakCached(TEXT, VOICE, dir, failing.d)).rejects.toThrow('PutObject failed');
    expect(readdirSync(dir)).toEqual([]);

    const { d, calls } = deps();
    const piece = await speakCached(TEXT, VOICE, dir, d);
    expect(piece.fresh).toBe(true);
    expect(calls.put).toEqual([KEY]);
  });

  it('never leaves a partly written piece at the cache path', async () => {
    // The write is interrupted after the bytes reach the disk and before the
    // piece is whole: stood in for by the peak measurement throwing.
    const { d } = deps({ peak: async () => { throw new Error('killed'); } });
    await expect(speakCached(TEXT, VOICE, dir, d)).rejects.toThrow('killed');
    expect(existsSync(join(dir, NAME))).toBe(false);
  });

  it('ignores a stray temporary file from a run that was stopped', async () => {
    writeFileSync(join(dir, `${NAME}.999.deadbeef.tmp`), 'clip');
    const { d, calls } = deps();
    const piece = await speakCached(TEXT, VOICE, dir, d);
    expect(piece.fresh).toBe(true);
    expect(calls.speak).toBe(1);
    expect(readFileSync(piece.path).equals(SOUND)).toBe(true);
  });

  it('serves a cached piece without the store or the synthesizer', async () => {
    writeFileSync(join(dir, NAME), SOUND);
    const { d, calls } = deps({ stored: async () => { throw new Error('not asked'); } });
    expect(await speakCached(TEXT, VOICE, dir, d)).toEqual({ path: join(dir, NAME), fresh: false });
    expect(calls.speak).toBe(0);
    expect(calls.put).toEqual([]);
  });

  it('takes a piece from the store without saying or storing it again', async () => {
    const { d, calls } = deps({ stored: async (key) => (key === KEY ? SOUND : null) });
    expect(await speakCached(TEXT, VOICE, dir, d)).toEqual({ path: join(dir, NAME), fresh: false });
    expect(calls.speak).toBe(0);
    expect(calls.put).toEqual([]);
    expect(readdirSync(dir)).toEqual([NAME]);
  });

  it('says a piece again when the stored one is silent', async () => {
    const { d, calls } = deps({ stored: async () => QUIET });
    const piece = await speakCached(TEXT, VOICE, dir, d);
    expect(piece.fresh).toBe(true);
    expect(calls.speak).toBe(1);
    expect(readFileSync(piece.path).equals(SOUND)).toBe(true);
  });

  it('hands back a piece that is silent three times, and never stores it', async () => {
    const { d, calls } = deps({ speak: async () => { calls.speak += 1; return QUIET; } });
    const piece = await speakCached(TEXT, VOICE, dir, d);
    expect(piece).toEqual({ path: join(dir, NAME), fresh: true, silent: true });
    expect(calls.speak).toBe(3);
    expect(calls.put).toEqual([]);
    expect(readdirSync(dir)).toEqual([NAME]);
  });

  it('asks the synthesizer again after a rate limit, and not after a refusal', async () => {
    let n = 0;
    const limited = deps({
      speak: async () => {
        n += 1;
        if (n === 1) throw Object.assign(new Error('rate limited'), { status: 429 });
        return SOUND;
      },
    });
    expect((await speakCached(TEXT, VOICE, dir, limited.d)).fresh).toBe(true);
    expect(limited.calls.waits).toBe(1);

    rmSync(join(dir, NAME));
    const refused = deps({ speak: async () => { throw Object.assign(new Error('bad input'), { status: 400 }); } });
    await expect(speakCached(TEXT, VOICE, dir, refused.d)).rejects.toThrow('bad input');
    expect(refused.calls.waits).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
  });
});

/** A Polly stand-in: records each request, answers with its text as the audio. */
function polly(fail?: () => Error | undefined) {
  const asked: Record<string, unknown>[] = [];
  const client = {
    send: async (command: { input: Record<string, unknown> }) => {
      const err = fail?.();
      if (err) throw err;
      asked.push(command.input);
      return { AudioStream: { transformToByteArray: async () => Buffer.from(String(command.input.Text)) } };
    },
  } as unknown as Parameters<typeof speak>[2];
  return { client, asked };
}

const awsError = (name: string, httpStatusCode?: number, more: object = {}) =>
  Object.assign(new Error(`${name} said`), { name, $metadata: { httpStatusCode } }, more);

describe('speak', () => {
  it('reads Jamie as Matthew and Thingy as Nate, and records both', () => {
    expect(VOICES).toEqual({ jamie: 'Matthew', thingy: 'Nate' });
    expect(VOICE_ID).toBe('polly-generative:Matthew+Nate');
  });

  it('asks Polly for plain text in the voice, at the rate pieces are assembled at', async () => {
    const { client, asked } = polly();
    expect((await speak('AT&T <3', { voice: THINGY_VOICE }, client)).toString()).toBe('AT&T <3');
    expect(asked).toEqual([
      { Text: 'AT&T <3', VoiceId: 'Nate', Engine: 'generative', OutputFormat: 'mp3', SampleRate: '24000' },
    ]);
  });

  it('says a text over the limit in several calls, broken after a sentence, losing no word', async () => {
    const text = 'A sentence of some length, said once. '.repeat(120).trim();
    const { client, asked } = polly();
    await speak(text, {}, client);
    const said = asked.map((a) => String(a.Text));
    expect(said.length).toBe(2);
    expect(said.every((t) => t.length <= SPEAK_LIMIT && t.endsWith('.'))).toBe(true);
    expect(said.join(' ')).toBe(text);
  });

  it('breaks at a space without a sentence, and anywhere without a space', () => {
    expect(speakParts('one two three', 8)).toEqual(['one two', 'three']);
    expect(speakParts('abcdefgh', 3)).toEqual(['abc', 'def', 'gh']);
    expect(speakParts('Short.')).toEqual(['Short.']);
  });

  it.each([
    ['a rate limit, which Polly answers with a 400', awsError('ThrottlingException', 400)],
    ['a service failure', awsError('ServiceFailureException', 500)],
    ['a timeout', awsError('AbortError')],
    ['a dropped connection', awsError('Error', undefined, { code: 'ECONNRESET' })],
  ])('is asked again after %s', async (_what, err) => {
    let n = 0;
    const { client } = polly(() => (n++ === 0 ? err : undefined));
    const { d, calls } = deps({ speak: (text, voice) => speak(text, { voice }, client) });
    expect((await speakCached(TEXT, VOICE, dir, d)).fresh).toBe(true);
    expect(calls.waits).toBe(1);
  });

  it('is not asked again when AWS refuses, and says why', async () => {
    const { client } = polly(() => awsError('AccessDeniedException', 403));
    const { d, calls } = deps({ speak: (text, voice) => speak(text, { voice }, client) });
    await expect(speakCached(TEXT, VOICE, dir, d)).rejects.toThrow('Polly speech failed: AccessDeniedException');
    expect(calls.waits).toBe(0);
  });
});
