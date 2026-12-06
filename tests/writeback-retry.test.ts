/**
 * A write-back whose first read fails tries once more (editing review,
 * 2026-12-06): on WT356 a dropped connection failed a Pinboard write in
 * 19 ms, and it stayed failed through all three sends. Pinboard is stubbed;
 * nothing leaves this machine.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const work = mkdtempSync(join(tmpdir(), 'wt-writeback-retry-'));
process.env.WT_BUILDER_DB = join(work, 'routes.db');
process.env.WT_BUILDER_WRITE_RETRY_MS = '0';

const { server } = await import('../src/server/index.ts');
const store = await import('../src/server/db.ts');
const config = await import('../src/server/config.ts');
const pinboard = await import('../src/server/integrations/pinboard.ts');

let base = '';
const realFetch = globalThis.fetch;
const URL_A = 'https://example.com/story';

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no address');
  base = `http://127.0.0.1:${addr.port}`;
  pinboard.PACE.ms = 0;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  rmSync(work, { recursive: true, force: true });
});

async function post(path: string, body: unknown = {}): Promise<{ status: number; body: any }> {
  const res = await realFetch(`${base}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function draft(number: number): Promise<string> {
  const saturday = new Date(Date.UTC(2027, 5, 5 + 7 * (number - 990300))).toISOString().slice(0, 10);
  const created = await post('/api/issues', { number, publication_date: saturday });
  const id = created.body.issue?.issue?.id as string;
  if (!id) throw new Error(JSON.stringify(created));
  const doc = store.getIssue(id)!.doc;
  doc.items['link-one'] = {
    type: 'pinboard_link', authorship: 'syndicated', source: 'Pinboard',
    channels: { website: true, email: true, audio: true },
    source_id: 'pinboard:hash', source_url: URL_A,
    title: 'A story', commentary: 'Edited here.', tags: ['notable'], section: 'Notable',
    source_snapshot: { title: 'A story', commentary: 'As scanned.', tags: ['notable'] },
    source_flags: { toread: 'no', shared: 'yes' },
    sync_state: 'failed', sync_error: 'could not read the bookmark first',
  };
  store.saveIssue(doc);
  return id;
}

describe('a write whose read fails', () => {
  let gets: number;
  let adds: number;
  let failReads: number;

  beforeEach(() => {
    gets = 0;
    adds = 0;
    config.credentials.pinboardToken = 'test-token';
    config.config.pinboardWriteBack = true;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname !== 'api.pinboard.in') return realFetch(input, init);
      const path = url.pathname.replace('/v1', '');
      if (path === '/posts/get') {
        gets++;
        if (gets <= failReads) throw new TypeError('fetch failed');
        return Response.json({ posts: [{
          href: URL_A, description: 'A story', extended: 'As scanned.', tags: 'notable',
          time: '2027-06-01T14:00:00Z', toread: 'no', shared: 'yes', hash: 'hash',
        }] });
      }
      if (path === '/posts/add') { adds++; return Response.json({ result_code: 'done' }); }
      throw new Error(`unexpected Pinboard call ${path}`);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    config.credentials.pinboardToken = undefined;
    config.config.pinboardWriteBack = false;
  });

  it('tries once more, and a second read that works writes it', async () => {
    failReads = 1;
    const id = await draft(990301);
    const res = await post(`/api/issues/${id}/items/link-one/writeback`);
    expect(res.status).toBe(200);
    expect(store.getIssue(id)!.doc.items['link-one']!.sync_state).toBe('synced');
    expect(gets).toBe(2);
    expect(adds).toBe(1);
  });

  it('tries only once more: two failed reads leave it failed, with nothing written', async () => {
    failReads = 5;
    const id = await draft(990302);
    await post(`/api/issues/${id}/items/link-one/writeback`);
    const item = store.getIssue(id)!.doc.items['link-one']!;
    expect(item.sync_state).toBe('failed');
    expect(item.sync_error).toContain('could not read the bookmark first');
    expect(gets).toBe(2);
    expect(adds).toBe(0);
  });
});
