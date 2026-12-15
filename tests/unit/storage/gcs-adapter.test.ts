import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  createGcsStorageAdapter,
  type GcsBucketLike,
  type GcsClientLike,
  type GcsFileLike,
  type GcsWritableLike,
} from '../../../src/storage';

const httpError = (status: number, message = 'boom') => Object.assign(new Error(message), { status, code: status });

interface FakeOptions {
  existing?: Record<string, { size: number; contentType?: string }>;
  failWrite?: unknown;
  hang?: boolean;
}

function makeClient(opts: FakeOptions = {}) {
  const objects = new Map(Object.entries(opts.existing ?? {}));
  const writes: Array<{ key: string; options: Parameters<GcsFileLike['createWriteStream']>[0]; data?: Uint8Array }> = [];
  const streams: Array<GcsWritableLike & { destroyed: boolean }> = [];
  const downloads = { count: 0 };

  const fileFor = (bucket: string, name: string): GcsFileLike => {
    const key = `${bucket}/${name}`;
    return {
      createWriteStream(options) {
        const emitter = new EventEmitter();
        const record: (typeof writes)[number] = { key, options };
        writes.push(record);
        const stream = {
          destroyed: false,
          once: (event: string, cb: (arg?: Error) => void) => emitter.once(event, cb),
          destroy(err?: Error) {
            stream.destroyed = true;
            emitter.emit('error', err ?? new Error('destroyed'));
          },
          end(data: Uint8Array) {
            record.data = data;
            if (opts.hang) return;
            if (opts.failWrite) return void emitter.emit('error', opts.failWrite);
            if (options.preconditionOpts?.ifGenerationMatch === 0 && objects.has(key)) {
              return void emitter.emit('error', httpError(412, 'conditionNotMet'));
            }
            objects.set(key, { size: data.byteLength, contentType: options.contentType });
            emitter.emit('finish');
          },
        } as unknown as GcsWritableLike & { destroyed: boolean };
        streams.push(stream);
        return stream;
      },
      delete: vi.fn(async () => {
        objects.delete(key);
      }),
      exists: vi.fn(async () => [objects.has(key)] as [boolean]),
      getMetadata: vi.fn(async () => {
        const obj = objects.get(key);
        if (!obj) throw httpError(404, 'No such object');
        return [{ size: String(obj.size), contentType: obj.contentType }] as [{ size: string; contentType?: string }];
      }),
      download: vi.fn(async () => {
        downloads.count += 1;
        return [Buffer.alloc(objects.get(key)?.size ?? 0, 1)] as [Buffer];
      }),
      publicUrl: () => `https://storage.googleapis.com/${bucket}/${name}`,
      getSignedUrl: vi.fn(async () => ['https://signed.example/obj?X-Goog-Signature=abc'] as [string]),
    };
  };

  const getFiles = vi.fn(async (query: { prefix?: string; maxResults?: number; pageToken?: string }) => {
    const files = [...objects.entries()]
      .filter(([k]) => k.startsWith(`media/${query.prefix ?? ''}`))
      .map(([k, v]) => ({
        name: k.slice('media/'.length),
        metadata: { size: String(v.size), timeCreated: '2026-01-02T03:04:05.000Z' },
      }));
    return [files, query.maxResults && files.length > query.maxResults ? { pageToken: 'next' } : null] as [
      typeof files,
      { pageToken?: string } | null,
    ];
  });

  const client: GcsClientLike = {
    bucket: (bucket: string): GcsBucketLike => ({ file: (name: string) => fileFor(bucket, name), getFiles }),
  };
  return { client, objects, writes, streams, getFiles, downloads };
}

describe('createGcsStorageAdapter', () => {
  it('uploads with a non-resumable write stream, content type and cache metadata', async () => {
    const { client, writes } = makeClient();
    const adapter = createGcsStorageAdapter(client);
    const result = await adapter.upload({
      bucket: 'media',
      path: '/products/shoe.webp',
      data: Buffer.from('img'),
      contentType: 'image/webp',
      cacheControl: 'public, max-age=3600',
      metadata: { owner: 'u1' },
    });

    expect(result).toEqual({
      bucket: 'media',
      path: 'products/shoe.webp',
      url: 'https://storage.googleapis.com/media/products/shoe.webp',
    });
    expect(writes[0]?.key).toBe('media/products/shoe.webp');
    expect(writes[0]?.options).toEqual({
      resumable: false,
      contentType: 'image/webp',
      metadata: { cacheControl: 'public, max-age=3600', metadata: { owner: 'u1' } },
    });
  });

  it('uses publicBaseUrl for returned URLs when configured', async () => {
    const { client } = makeClient();
    const adapter = createGcsStorageAdapter(client, { publicBaseUrl: 'https://cdn.example.com/' });
    const result = await adapter.upload({ bucket: 'media', path: 'a b.webp', data: Buffer.from('x'), contentType: 'image/webp' });
    expect(result.url).toBe('https://cdn.example.com/a%20b.webp');
    expect(await adapter.getPublicUrl?.('media', 'a.webp')).toBe('https://cdn.example.com/a.webp');
  });

  it('sets ifGenerationMatch: 0 for upsert:false and maps a 412 to EEXIST', async () => {
    const { client, writes } = makeClient({ existing: { 'media/a.webp': { size: 1 } } });
    const adapter = createGcsStorageAdapter(client);
    await expect(
      adapter.upload({ bucket: 'media', path: 'a.webp', data: Buffer.from('x'), contentType: 'image/webp', upsert: false }),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(writes[0]?.options.preconditionOpts).toEqual({ ifGenerationMatch: 0 });
  });

  it('does not set a precondition when overwriting is allowed', async () => {
    const { client, writes } = makeClient({ existing: { 'media/a.webp': { size: 1 } } });
    await createGcsStorageAdapter(client).upload({
      bucket: 'media', path: 'a.webp', data: Buffer.from('x'), contentType: 'image/webp',
    });
    expect(writes[0]?.options.preconditionOpts).toBeUndefined();
  });

  it('rejects traversal keys and invalid metadata before touching GCS', async () => {
    const { client, writes } = makeClient();
    const adapter = createGcsStorageAdapter(client);
    await expect(
      adapter.upload({ bucket: 'media', path: '../secret', data: Buffer.from('x'), contentType: 'image/webp' }),
    ).rejects.toThrow();
    await expect(
      adapter.upload({
        bucket: 'media', path: 'a.webp', data: Buffer.from('x'), contentType: 'image/webp',
        metadata: { bad: 'line\r\nbreak' },
      }),
    ).rejects.toThrow();
    expect(writes).toHaveLength(0);
  });

  it('destroys the write stream when the signal aborts mid-upload', async () => {
    const { client, streams } = makeClient({ hang: true });
    const controller = new AbortController();
    const pending = createGcsStorageAdapter(client).upload({
      bucket: 'media', path: 'a.webp', data: Buffer.from('x'), contentType: 'image/webp', signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(streams[0]?.destroyed).toBe(true);
  });

  it('does not start an upload when the signal is already aborted', async () => {
    const { client, writes } = makeClient();
    const controller = new AbortController();
    controller.abort();
    await expect(
      createGcsStorageAdapter(client).upload({
        bucket: 'media', path: 'a.webp', data: Buffer.from('x'), contentType: 'image/webp', signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(writes).toHaveLength(0);
  });

  it('normalizes provider errors', async () => {
    const { client } = makeClient({ failWrite: httpError(403, 'denied') });
    await expect(
      createGcsStorageAdapter(client).upload({ bucket: 'media', path: 'a.webp', data: Buffer.from('x'), contentType: 'image/webp' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('deletes with ignoreNotFound, and reports exists/stat', async () => {
    const { client, objects } = makeClient({ existing: { 'media/a.webp': { size: 7, contentType: 'image/webp' } } });
    const adapter = createGcsStorageAdapter(client);
    expect(await adapter.exists?.('media', 'a.webp')).toBe(true);
    expect(await adapter.stat?.('media', 'a.webp')).toEqual({ size: 7, contentType: 'image/webp' });
    expect(await adapter.stat?.('media', 'missing.webp')).toBeNull();
    await adapter.delete('media', 'a.webp');
    expect(objects.has('media/a.webp')).toBe(false);
    expect(await adapter.exists?.('media', 'a.webp')).toBe(false);
  });

  it('lists relative names with prefix, limit and cursor', async () => {
    const { client, getFiles } = makeClient({
      existing: { 'media/p/a.webp': { size: 1 }, 'media/p/b.webp': { size: 2 }, 'media/q/c.webp': { size: 3 } },
    });
    const res = await createGcsStorageAdapter(client).list?.('media', 'p', { limit: 1, cursor: 'tok' });
    expect(getFiles).toHaveBeenCalledWith({ autoPaginate: false, prefix: 'p/', maxResults: 1, pageToken: 'tok' });
    expect(res?.items.map((e) => e.name)).toEqual(['a.webp', 'b.webp']);
    expect(res?.items[0]).toMatchObject({ id: 'p/a.webp', size: 1, createdAt: '2026-01-02T03:04:05.000Z' });
    expect(res?.nextCursor).toBe('next');
  });

  it('parses only Google Cloud Storage and publicBaseUrl URLs', () => {
    const { client } = makeClient();
    const adapter = createGcsStorageAdapter(client, { publicBaseUrl: 'https://cdn.example.com/img' });
    expect(adapter.parseUrl?.('https://storage.googleapis.com/media/p/a%20b.webp')).toEqual({ bucket: 'media', path: 'p/a b.webp' });
    expect(adapter.parseUrl?.('https://media.storage.googleapis.com/p/a.webp')).toEqual({ bucket: 'media', path: 'p/a.webp' });
    expect(adapter.parseUrl?.('https://cdn.example.com/img/p/a.webp')).toEqual({ path: 'p/a.webp' });
    expect(adapter.parseUrl?.('https://evil.example.com/media/a.webp')).toBeNull();
    expect(adapter.parseUrl?.('http://storage.googleapis.com/media/a.webp')).toBeNull();
    expect(adapter.parseUrl?.('https://storage.googleapis.com/media/../x.webp')).toBeNull();
  });

  it('deleteByUrl deletes known URLs, ignores foreign hosts and CDN URLs without a bucket', async () => {
    const { client, objects } = makeClient({ existing: { 'media/a.webp': { size: 1 } } });
    const adapter = createGcsStorageAdapter(client, { publicBaseUrl: 'https://cdn.example.com' });
    expect(await adapter.deleteByUrl?.('https://evil.example.com/media/a.webp')).toBe(false);
    expect(await adapter.deleteByUrl?.('https://cdn.example.com/a.webp')).toBe(false);
    expect(objects.has('media/a.webp')).toBe(true);
    expect(await adapter.deleteByUrl?.('https://storage.googleapis.com/media/a.webp')).toBe(true);
    expect(objects.has('media/a.webp')).toBe(false);
    expect(await adapter.deleteByUrl?.('https://storage.googleapis.com/media/a.webp')).toBe(false);
  });

  it('downloads bytes and enforces maxBytes without fetching an oversized object', async () => {
    const { client, downloads } = makeClient({ existing: { 'media/a.webp': { size: 10 } } });
    const adapter = createGcsStorageAdapter(client);
    expect((await adapter.download?.('media', 'a.webp'))?.byteLength).toBe(10);
    expect(downloads.count).toBe(1);
    await expect(adapter.download?.('media', 'a.webp', { maxBytes: 5 })).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
    await expect(adapter.download?.('media', 'missing.webp', { maxBytes: 5 })).rejects.toMatchObject({ status: 404 });
    expect(downloads.count).toBe(1);
  });

  it('creates v4 signed read URLs with the requested expiry', async () => {
    const { client } = makeClient();
    const before = Date.now();
    const res = await createGcsStorageAdapter(client).createPresignedDownload?.('media', 'a.webp', { expiresInSeconds: 120 });
    expect(res?.url).toContain('X-Goog-Signature');
    const delta = new Date(res?.expiresAt ?? 0).getTime() - before;
    expect(delta).toBeGreaterThanOrEqual(119_000);
    expect(delta).toBeLessThanOrEqual(121_000);
  });

  it('healthCheck probes the configured bucket and reports failures without throwing', async () => {
    const ok = makeClient();
    const adapter = createGcsStorageAdapter(ok.client, { healthCheckBucket: 'media' });
    expect((await adapter.healthCheck?.())?.ok).toBe(true);
    expect(ok.getFiles).toHaveBeenCalledWith({ autoPaginate: false, maxResults: 1 });

    const bad = makeClient();
    bad.getFiles.mockRejectedValueOnce(httpError(403, 'denied'));
    const failed = await createGcsStorageAdapter(bad.client, { healthCheckBucket: 'media' }).healthCheck?.();
    expect(failed?.ok).toBe(false);

    const unprobed = await createGcsStorageAdapter(makeClient().client).healthCheck?.();
    expect(unprobed).toMatchObject({ ok: true });
    expect(unprobed?.message).toMatch(/not contacted/);
  });
});
