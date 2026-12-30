/** The checking passes: what a fix may touch, when the reads stop, and that nothing is skipped in silence. */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { callJson, retrieve } = vi.hoisted(() => ({ callJson: vi.fn(), retrieve: vi.fn() }));
vi.mock('../src/server/editorial.ts', () => ({ callJson, EDITOR_MODEL: 'test' }));
vi.mock('../src/server/integrations/librarian.ts', () => ({ retrieve }));

const { applyFixes, checkDraft, MAX_ROUNDS, settle } = await import('../src/server/podcast/transcript-check.ts');
const fix = (was: string, now: string) => ({ was, now, why: 'WT45' });

describe('a fix', () => {
  it('is made everywhere the words stand whole, and nowhere inside another word', () => {
    const r = applyFixes('Carlos met Dr. Carlos. Carlosian.', [fix('Carlos', 'Carlis')]);
    expect(r.text).toBe('Carlis met Dr. Carlis. Carlosian.');
    expect(r.made).toHaveLength(1);
  });

  it('is refused when it is not there, changes nothing, or is a rewrite', () => {
    const text = 'So you know I was like going there today with all of my friends.';
    const r = applyFixes(text, [fix('Bob', 'Rob'), fix('So', 'So'), fix('So you know I was like going', 'I went'), fix('today', 'to\n\nday')]);
    expect(r.text).toBe(text);
    expect(r.refused).toHaveLength(4);
  });

  it('writes a dollar sign as it is', () => {
    expect(applyFixes('It cost five.', [fix('five', '$&5')]).text).toBe('It cost $&5.');
  });

  it('undone leaves the list; refined keeps where it began', () => {
    expect(settle([fix('a', 'b')], [fix('b', 'a')])).toEqual([]);
    expect(settle([fix('a', 'b')], [fix('b', 'c')])).toEqual([fix('a', 'c')]);
  });
});

describe('the passes', () => {
  const hints = { prompt: 'p', keywords: ['Jamie Thingelstad'] };
  const check = (again = vi.fn(async (_h: { keywords: string[] }) => 'heard')) => {
    const missed: string[] = [];
    return { again, done: checkDraft('Dr. Carlos taught it.', 'second', hints, again, missed, 'now') };
  };
  const answers = (...reads: { fixes: unknown[]; doubts: unknown[] }[]) => {
    callJson.mockReset();
    callJson.mockResolvedValueOnce({ lookups: [{ name: 'Carlos', query: 'professor' }], spellings: [] });
    callJson.mockResolvedValueOnce({ names: ['John Carlis'] });
    for (const r of reads) callJson.mockResolvedValueOnce(r);
  };
  beforeEach(() => { retrieve.mockReset(); retrieve.mockResolvedValue([{ label: 'WT45', text: 'John Carlis' }]); });

  it('hear the audio again with the names the archive gave, and stop when a read changes nothing', async () => {
    answers({ fixes: [fix('Carlos', 'Carlis')], doubts: [] }, { fixes: [], doubts: [] });
    const { again, done } = check();
    const r = await done;
    expect(again.mock.calls[0]![0].keywords).toContain('John Carlis');
    expect(r.text).toBe('Dr. Carlis taught it.');
    expect(r.check).toMatchObject({ rounds: 1, missed: [], doubts: [] });
    expect(JSON.stringify(callJson.mock.calls[3]![0].messages)).toContain('Dr. Carlis taught it.');
  });

  it('say so when they stop while still finding things', async () => {
    const flip = [fix('Carlos', 'Carlis'), fix('Carlis', 'Carlos')];
    answers(...Array.from({ length: MAX_ROUNDS + 1 }, (_, i) => ({ fixes: [flip[i % 2]!], doubts: [] })));
    const r = await check().done;
    expect(r.check.rounds).toBe(MAX_ROUNDS);
    expect(r.check.missed.join()).toMatch(/still made a fix/);
  });

  it('say so when the archive or the third listen is down, and go on', async () => {
    retrieve.mockRejectedValue(new Error('The archive was too busy to answer.'));
    answers({ fixes: [], doubts: [] }, { fixes: [], doubts: [] });
    const r = await check(vi.fn(async () => { throw new Error('down'); })).done;
    expect(r.check.missed.join(' ')).toMatch(/1 of 1 archive lookups failed.*third listen/);
  });

  it('a fix that could not be made is left as a doubt', async () => {
    const wild = fix('Carlos taught it', 'Carlis, who was a wonderful man, taught it');
    answers({ fixes: [wild], doubts: [] }, { fixes: [wild], doubts: [] });
    const r = await check().done;
    expect(r.text).toBe('Dr. Carlos taught it.');
    expect(r.check.doubts[0]!.text).toBe('Carlos taught it');
  });
});
