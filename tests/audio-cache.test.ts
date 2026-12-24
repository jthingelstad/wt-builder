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

import { pieceKey, speakCached, SILENT_DB, TTS_STORE_PREFIX, type PieceDeps } from '../src/server/integrations/audio.ts';

const VOICE = 'echo';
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
