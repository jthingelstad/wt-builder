/**
 * Fetching a picture to rehost or to cut a cover from. The URL is whatever
 * a swept post or a pasted item names, and the picture ends up on the public
 * CDN, so the fetch is the link wand's guarded one: public addresses only,
 * at every hop, and a cap on what is read. DNS, fetch and S3 are stand-ins;
 * nothing leaves the machine.
 */
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { lookup, s3 } = vi.hoisted(() => ({ lookup: vi.fn(), s3: { puts: [] as { Key?: string }[] } }));
vi.mock('node:dns/promises', () => ({ lookup, default: { lookup } }));
vi.mock('@aws-sdk/client-s3', async (importOriginal) => {
  const real = await importOriginal<typeof import('@aws-sdk/client-s3')>();
  return {
    ...real,
    S3Client: class {
      async send(command: { input: { Key?: string } }) {
        if (command instanceof real.HeadObjectCommand) {
          throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
        }
        s3.puts.push(command.input);
        return {};
      }
    },
  };
});

const { fetchImage, rehost } = await import('../src/server/integrations/images.ts');
const { buildCover } = await import('../src/server/integrations/cover.ts');
const { readBytesWithin } = await import('../src/server/integrations/page.ts');

const jpeg = () => sharp({ create: { width: 64, height: 48, channels: 3, background: '#336699' } }).jpeg().toBuffer();
const image = async () => new Response(new Uint8Array(await jpeg()), { status: 200, headers: { 'content-type': 'image/jpeg' } });

beforeEach(() => {
  s3.puts.length = 0;
  lookup.mockReset();
  lookup.mockImplementation(async (host: string) => [{
    address: host === 'inside.example' ? '100.101.102.103' : '93.184.216.34', family: 4,
  }]);
});
afterEach(() => vi.unstubAllGlobals());

describe('fetching a picture', () => {
  it('reads a public picture, following a public redirect by hand', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/p.jpg' } }))
      .mockResolvedValueOnce(await image());
    vi.stubGlobal('fetch', fetch);
    const bytes = await fetchImage('https://example.com/p.jpg');
    expect(bytes.equals(await jpeg())).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0]![1]).toMatchObject({ redirect: 'manual' });
  });

  it.each([
    'http://127.0.0.1:4317/api/issues',
    'http://[::1]/x.png',
    'http://100.101.102.103/photo.jpg',
    'http://169.254.169.254/latest/meta-data',
    'https://inside.example/photo.jpg',
  ])('refuses %s without asking it', async (url) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(fetchImage(url)).rejects.toThrow('is not a public address');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a public address that redirects to a loopback one', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:4317/secret.png' } }));
    vi.stubGlobal('fetch', fetch);
    await expect(fetchImage('https://example.com/p.jpg')).rejects.toThrow('127.0.0.1 is not a public address');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('stops at the cap, whether or not the server says how much is coming', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(5000), { status: 200, headers: { 'content-length': '5000' } })));
    await expect(fetchImage('https://example.com/big.jpg', 1000)).rejects.toThrow('larger than 1000 bytes');

    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) { sent += 1; controller.enqueue(new Uint8Array(400)); },
    });
    await expect(readBytesWithin(new Response(endless), 1000)).rejects.toThrow('larger than 1000 bytes');
    expect(sent).toBeLessThan(10);

    expect((await readBytesWithin(new Response(new Uint8Array(1000)), 1000)).length).toBe(1000);
  });

  it('says so when the server refuses the picture', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('gone', { status: 404, statusText: 'Not Found' })));
    await expect(fetchImage('https://example.com/p.jpg')).rejects.toThrow('fetch https://example.com/p.jpg failed: 404');
  });
});

describe('what uses it', () => {
  it('a rehost puts nothing on the CDN from a tailnet address, or from a redirect to one', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 301, headers: { location: 'http://100.101.102.103/private.jpg' } }));
    vi.stubGlobal('fetch', fetch);
    await expect(rehost('http://127.0.0.1:4317/x.png', 990)).rejects.toThrow('is not a public address');
    await expect(rehost('https://example.com/p.jpg', 990)).rejects.toThrow('is not a public address');
    expect(s3.puts).toEqual([]);
  });

  it('a rehost still copies a public picture', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => image()));
    const done = await rehost('https://example.com/p.jpg', 990);
    expect(done.url).toMatch(/^https:\/\/files\.thingelstad\.com\/weekly-thing\/990\/images\/[0-9a-f]{12}\.jpg$/);
    expect(s3.puts).toHaveLength(1);
  });

  it('a cover is the show art, not a loopback picture', async () => {
    const fetch = vi.fn(async () => image());
    vi.stubGlobal('fetch', fetch);
    const cover = await buildCover({ number: 990, coverSource: 'http://127.0.0.1:4317/x.png' });
    expect(cover.source).toBe('show art');
    expect(fetch).not.toHaveBeenCalled();
  });
});
