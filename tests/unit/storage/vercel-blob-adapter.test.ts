import { describe, expect, it, vi } from 'vitest';
import { createVercelBlobStorageAdapter, type VercelBlobClientLike } from '../../../src/storage';

const STORE = 'https://abc123.public.blob.vercel-storage.com';

class BlobNotFoundError extends Error {
  constructor() {
    super('Vercel Blob: The requested blob does not exist');
    this.name = 'BlobNotFoundError';
  }
}

function makeClient(overrides: Partial<VercelBlobClientLike> = {}) {
  const client = {
    put: vi.fn(async (pathname: string) => ({ url: `${STORE}/${pathname}`, pathname })),
    del: vi.fn(async () => undefined),
    head: vi.fn(async (pathname: string) => ({
      url: `${STORE}/${pathname}`,
      pathname,
      size: 42,
      contentType: 'image/webp',
    })),
    list: vi.fn(async () => ({ blobs: [], hasMore: false })),
    ...overrides,
  } satisfies VercelBlobClientLike;
  return client;
}

describe('createVercelBlobStorageAdapter', () => {
  it('uploads under "<bucket>/<path>" with public access, no random suffix and a cache max-age', async () => {
    const client = makeClient();
    const adapter = createVercelBlobStorageAdapter(client, { token: 'tok' });
    const result = await adapter.upload({
      bucket: 'media',
      path: '/products/shoe.webp',
      data: Buffer.from('img'),
      contentType: 'image/webp',
      cacheControl: 'public, max-age=3600',
    });

    expect(result).toEqual({
      bucket: 'media',
      path: 'products/shoe.webp',
      url: `${STORE}/media/products/shoe.webp`,
    });
    expect(client.put).toHaveBeenCalledWith('media/products/shoe.webp', expect.any(Buffer), {
      access: 'public',
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: 'image/webp',
      cacheControlMaxAge: 3600,
      token: 'tok',
    });
  });

  it('enforces the 60 second minimum cache age and forwards the abort signal', async () => {
    const client = makeClient();
    const adapter = createVercelBlobStorageAdapter(client);
    const controller = new AbortController();
    await adapter.upload({
      bucket: 'media', path: 'a.png', data: Buffer.from('x'), contentType: 'image/png',
      cacheControl: 'max-age=5', signal: controller.signal,
    });
    expect(vi.mocked(client.put).mock.calls[0][2]).toMatchObject({
      cacheControlMaxAge: 60,
      abortSignal: controller.signal,
    });
  });

  it('maps an "already exists" error to EEXIST when upsert is false', async () => {
    const client = makeClient({
      put: vi.fn(async () => {
        throw new Error('Vercel Blob: This blob already exists, use `allowOverwrite: true`');
      }),
    });
    const adapter = createVercelBlobStorageAdapter(client);
    await expect(
      adapter.upload({ bucket: 'media', path: 'a.png', data: Buffer.from('x'), contentType: 'image/png', upsert: false }),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(vi.mocked(client.put).mock.calls[0][2]).toMatchObject({ allowOverwrite: false });
  });

  it('blocks path traversal and invalid metadata before calling the SDK', async () => {
    const client = makeClient();
    const adapter = createVercelBlobStorageAdapter(client);
    await expect(
      adapter.upload({ bucket: 'media', path: '../secret.png', data: Buffer.from('x'), contentType: 'image/png' }),
    ).rejects.toThrow(/path traversal/i);
    await expect(
      adapter.upload({
        bucket: 'media', path: 'a.png', data: Buffer.from('x'), contentType: 'image/png',
        metadata: { note: 'café' },
      }),
    ).rejects.toThrow(/printable ASCII/);
    expect(client.put).not.toHaveBeenCalled();
  });

  it('normalizes provider failures into UploadKitError', async () => {
    const client = makeClient({
      put: vi.fn(async () => {
        throw Object.assign(new Error('Vercel Blob: Access denied, please provide a valid token'), { status: 403 });
      }),
    });
    const adapter = createVercelBlobStorageAdapter(client);
    await expect(
      adapter.upload({ bucket: 'media', path: 'a.png', data: Buffer.from('x'), contentType: 'image/png' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('deletes by bucket and path', async () => {
    const client = makeClient();
    const adapter = createVercelBlobStorageAdapter(client);
    await adapter.delete('media', 'products/shoe.webp');
    expect(client.del).toHaveBeenCalledWith('media/products/shoe.webp', {});
  });

  it('reports existence and stats, treating BlobNotFoundError as missing', async () => {
    const adapter = createVercelBlobStorageAdapter(makeClient());
    expect(await adapter.exists!('media', 'a.png')).toBe(true);
    expect(await adapter.stat!('media', 'a.png')).toEqual({ size: 42, contentType: 'image/webp' });

    const missing = createVercelBlobStorageAdapter(
      makeClient({ head: vi.fn(async () => { throw new BlobNotFoundError(); }) }),
    );
    expect(await missing.exists!('media', 'a.png')).toBe(false);
    expect(await missing.stat!('media', 'a.png')).toBeNull();
  });

  it('builds public URLs from publicBaseUrl, or resolves them through head()', async () => {
    const withBase = createVercelBlobStorageAdapter(makeClient(), { publicBaseUrl: `${STORE}/` });
    expect(await withBase.getPublicUrl!('media', 'a.png')).toBe(`${STORE}/media/a.png`);

    const client = makeClient();
    const withoutBase = createVercelBlobStorageAdapter(client);
    expect(await withoutBase.getPublicUrl!('media', 'a.png')).toBe(`${STORE}/media/a.png`);
    expect(client.head).toHaveBeenCalledTimes(1);
  });

  it('lists a folder with prefix, relative names and cursor pagination', async () => {
    const client = makeClient({
      list: vi.fn(async () => ({
        blobs: [
          { url: `${STORE}/media/shoes/a.webp`, pathname: 'media/shoes/a.webp', size: 10, uploadedAt: new Date('2026-01-02T00:00:00Z') },
          { url: `${STORE}/media/shoes/b.webp`, pathname: 'media/shoes/b.webp', size: 20, uploadedAt: '2026-01-03T00:00:00Z' },
        ],
        cursor: 'next-page',
        hasMore: true,
      })),
    });
    const adapter = createVercelBlobStorageAdapter(client);
    const result = await adapter.list!('media', 'shoes', { limit: 2, cursor: 'c0' });

    expect(client.list).toHaveBeenCalledWith({ prefix: 'media/shoes/', limit: 2, cursor: 'c0' });
    expect(result.items).toEqual([
      { name: 'a.webp', id: 'media/shoes/a.webp', size: 10, createdAt: '2026-01-02T00:00:00.000Z' },
      { name: 'b.webp', id: 'media/shoes/b.webp', size: 20, createdAt: '2026-01-03T00:00:00.000Z' },
    ]);
    expect(result.nextCursor).toBe('next-page');
  });

  it('returns an empty page when the client has no list()', async () => {
    const adapter = createVercelBlobStorageAdapter(makeClient({ list: undefined }));
    expect((await adapter.list!('media')).items).toEqual([]);
  });

  it('parses store URLs and rejects foreign hosts', () => {
    const adapter = createVercelBlobStorageAdapter(makeClient());
    expect(adapter.parseUrl!(`${STORE}/media/products/shoe.webp`)).toEqual({ bucket: 'media', path: 'products/shoe.webp' });
    expect(adapter.parseUrl!('https://evil.example.com/media/a.png')).toBeNull();
    expect(adapter.parseUrl!(`${STORE}/only-one-segment`)).toBeNull();
    expect(adapter.parseUrl!('not a url')).toBeNull();

    const custom = createVercelBlobStorageAdapter(makeClient(), { publicBaseUrl: 'https://cdn.example.com' });
    expect(custom.parseUrl!('https://cdn.example.com/media/a.png')).toEqual({ bucket: 'media', path: 'a.png' });
    expect(custom.parseUrl!(`${STORE}/media/a.png`)).toBeNull();
  });

  it('deletes by URL only for recognised store URLs', async () => {
    const client = makeClient();
    const adapter = createVercelBlobStorageAdapter(client);
    expect(await adapter.deleteByUrl!(`${STORE}/media/a.png`)).toBe(true);
    expect(client.del).toHaveBeenCalledWith('media/a.png', {});
    expect(await adapter.deleteByUrl!('https://evil.example.com/media/a.png')).toBe(false);
    expect(client.del).toHaveBeenCalledTimes(1);
  });

  it('downloads bytes and enforces maxBytes', async () => {
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4])));
    const adapter = createVercelBlobStorageAdapter(makeClient(), { publicBaseUrl: STORE, fetch: fetchMock as typeof fetch });
    expect(Array.from(await adapter.download!('media', 'a.png'))).toEqual([1, 2, 3, 4]);
    expect(fetchMock).toHaveBeenCalledWith(`${STORE}/media/a.png`);
    await expect(adapter.download!('media', 'a.png', { maxBytes: 2 })).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
  });

  it('maps a 404 download to a normalized not-found error', async () => {
    const fetchMock = vi.fn(async () => new Response('nope', { status: 404 }));
    const adapter = createVercelBlobStorageAdapter(makeClient(), { publicBaseUrl: STORE, fetch: fetchMock as typeof fetch });
    await expect(adapter.download!('media', 'missing.png')).rejects.toMatchObject({ status: 404 });
  });

  it('health check reports ok and failures without throwing', async () => {
    const ok = await createVercelBlobStorageAdapter(makeClient()).healthCheck!();
    expect(ok.ok).toBe(true);

    const bad = await createVercelBlobStorageAdapter(
      makeClient({ list: vi.fn(async () => { throw Object.assign(new Error('Unauthorized'), { status: 401 }); }) }),
    ).healthCheck!();
    expect(bad.ok).toBe(false);
    expect(bad.message).toMatch(/Authentication failed/);
  });
});
