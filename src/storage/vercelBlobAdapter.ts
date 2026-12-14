import { UploadKitError } from '../types/errors';
import { normalizeStorageError, sanitizeStorageKey, toStorageFailure } from './errorNormalizer';
import {
  type StorageAdapter, type StorageDownloadOptions, type StorageHealthCheckResult,
  type StorageListOptions, type StoragePaginatedListResult, type StorageUploadParams,
  type StorageUploadResult, toPaginatedListResult, validateStorageMetadata,
} from './types';

interface VercelBlobCommonOptions {
  token?: string;
  abortSignal?: AbortSignal;
}

/**
 * Minimal structural interface matching the `@vercel/blob` functions this adapter uses.
 * Pass `{ put, del, head, list }` straight from `@vercel/blob`; no runtime dependency is added.
 */
export interface VercelBlobClientLike {
  put(
    pathname: string,
    body: Buffer | Uint8Array,
    options: VercelBlobCommonOptions & {
      access: 'public';
      addRandomSuffix?: boolean;
      allowOverwrite?: boolean;
      contentType?: string;
      cacheControlMaxAge?: number;
    },
  ): Promise<{ url: string; pathname: string }>;
  del(urlOrPathname: string | string[], options?: VercelBlobCommonOptions): Promise<void>;
  head(
    urlOrPathname: string,
    options?: VercelBlobCommonOptions,
  ): Promise<{ url: string; pathname: string; size: number; contentType: string }>;
  list?(
    options?: VercelBlobCommonOptions & { prefix?: string; limit?: number; cursor?: string },
  ): Promise<{
    blobs: Array<{ url: string; pathname: string; size: number; uploadedAt: Date | string }>;
    cursor?: string;
    hasMore: boolean;
  }>;
}

export interface VercelBlobStorageAdapterOptions {
  /** Read/write token. Falls back to `BLOB_READ_WRITE_TOKEN` inside `@vercel/blob` when omitted. */
  token?: string;
  /**
   * Public base URL of your store, e.g. `https://<store-id>.public.blob.vercel-storage.com`.
   * Lets `getPublicUrl` and `parseUrl` work without a network call and accept custom domains.
   */
  publicBaseUrl?: string;
  /** Custom `fetch` used by `download` (defaults to the global `fetch`). */
  fetch?: typeof fetch;
}

const VERCEL_BLOB_HOST_SUFFIX = '.blob.vercel-storage.com';
const DEFAULT_MAX_AGE_SECONDS = 2592000;
const MIN_MAX_AGE_SECONDS = 60;

/** Vercel Blob has a single flat namespace, so `bucket` becomes the first path segment. */
function toBlobKey(bucket: string, rawPath: string): string {
  return `${sanitizeStorageKey(bucket, 'Vercel Blob')}/${sanitizeStorageKey(rawPath, 'Vercel Blob')}`;
}

function readMaxAgeSeconds(cacheControl?: string): number {
  const match = cacheControl ? /max-age=(\d+)/i.exec(cacheControl) : null;
  const seconds = match ? Number(match[1]) : DEFAULT_MAX_AGE_SECONDS;
  return Math.max(seconds, MIN_MAX_AGE_SECONDS);
}

function isNotFound(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const shape = err as { name?: string; message?: string; status?: number };
  return shape.name === 'BlobNotFoundError' || shape.status === 404 || /does not exist/i.test(shape.message ?? '');
}

function isAlreadyExists(err: unknown): boolean {
  return err instanceof Error && /already exists/i.test(err.message);
}

/**
 * Plug in the `@vercel/blob` functions as a `StorageAdapter`.
 *
 * ```ts
 * import { put, del, head, list } from '@vercel/blob';
 * const storage = createVercelBlobStorageAdapter({ put, del, head, list });
 * ```
 */
export function createVercelBlobStorageAdapter(
  client: VercelBlobClientLike,
  options: VercelBlobStorageAdapterOptions = {},
): StorageAdapter {
  const baseUrl = options.publicBaseUrl?.replace(/\/+$/, '');
  const common = (signal?: AbortSignal): VercelBlobCommonOptions => ({
    ...(options.token ? { token: options.token } : {}),
    ...(signal ? { abortSignal: signal } : {}),
  });

  function parseUrl(url: string): { bucket?: string; path: string } | null {
    try {
      const parsed = new URL(url);
      const hostOk = baseUrl
        ? parsed.origin === new URL(baseUrl).origin
        : parsed.hostname.endsWith(VERCEL_BLOB_HOST_SUFFIX);
      if (!hostOk) return null;
      const segments = decodeURIComponent(parsed.pathname).split('/').filter(Boolean);
      if (segments.length < 2) return null;
      const [bucket, ...rest] = segments;
      return { bucket, path: sanitizeStorageKey(rest.join('/'), 'Vercel Blob') };
    } catch {
      return null;
    }
  }

  return {
    async upload(params: StorageUploadParams): Promise<StorageUploadResult> {
      const key = toBlobKey(params.bucket, params.path);
      validateStorageMetadata(params.metadata);
      try {
        const res = await client.put(key, params.data, {
          access: 'public',
          addRandomSuffix: false,
          allowOverwrite: params.upsert === undefined ? true : params.upsert,
          contentType: params.contentType,
          cacheControlMaxAge: readMaxAgeSeconds(params.cacheControl),
          ...common(params.signal),
        });
        return { bucket: params.bucket, path: sanitizeStorageKey(params.path, 'Vercel Blob'), url: res.url };
      } catch (err) {
        if (params.upsert === false && isAlreadyExists(err)) {
          const existsErr = new Error(`Object already exists at ${params.bucket}/${params.path}`) as Error & { code?: string };
          existsErr.code = 'EEXIST';
          throw existsErr;
        }
        throw toStorageFailure(err, { provider: 'vercel-blob', operation: 'upload' });
      }
    },

    async delete(bucket: string, path: string): Promise<void> {
      try {
        await client.del(toBlobKey(bucket, path), common());
      } catch (err) {
        throw toStorageFailure(err, { provider: 'vercel-blob', operation: 'delete' });
      }
    },

    async exists(bucket: string, path: string): Promise<boolean> {
      try {
        await client.head(toBlobKey(bucket, path), common());
        return true;
      } catch (err) {
        if (isNotFound(err)) return false;
        throw toStorageFailure(err, { provider: 'vercel-blob', operation: 'exists' });
      }
    },

    async stat(bucket: string, path: string) {
      try {
        const meta = await client.head(toBlobKey(bucket, path), common());
        return { size: meta.size, ...(meta.contentType ? { contentType: meta.contentType } : {}) };
      } catch (err) {
        if (isNotFound(err)) return null;
        throw toStorageFailure(err, { provider: 'vercel-blob', operation: 'stat' });
      }
    },

    async getPublicUrl(bucket: string, path: string): Promise<string> {
      const key = toBlobKey(bucket, path);
      if (baseUrl) return `${baseUrl}/${key}`;
      try {
        return (await client.head(key, common())).url;
      } catch (err) {
        throw toStorageFailure(err, { provider: 'vercel-blob', operation: 'getPublicUrl' });
      }
    },

    async list(bucket: string, folder?: string, listOptions?: StorageListOptions): Promise<StoragePaginatedListResult> {
      if (!client.list) return toPaginatedListResult([]);
      const root = `${sanitizeStorageKey(bucket, 'Vercel Blob')}/`;
      const prefix = folder ? `${root}${sanitizeStorageKey(folder, 'Vercel Blob')}/` : root;
      try {
        const res = await client.list({
          prefix,
          ...(listOptions?.limit !== undefined ? { limit: listOptions.limit } : {}),
          ...(listOptions?.cursor ? { cursor: listOptions.cursor } : {}),
          ...common(),
        });
        const entries = res.blobs.map((blob) => ({
          name: blob.pathname.slice(prefix.length),
          id: blob.pathname,
          size: blob.size,
          createdAt: new Date(blob.uploadedAt).toISOString(),
        }));
        return toPaginatedListResult(entries, res.hasMore ? res.cursor : undefined);
      } catch (err) {
        throw toStorageFailure(err, { provider: 'vercel-blob', operation: 'list' });
      }
    },

    parseUrl,

    async deleteByUrl(url: string): Promise<boolean> {
      const parsed = parseUrl(url);
      if (!parsed?.bucket) return false;
      try {
        await client.del(`${parsed.bucket}/${parsed.path}`, common());
        return true;
      } catch (err) {
        if (isNotFound(err)) return false;
        throw toStorageFailure(err, { provider: 'vercel-blob', operation: 'delete' });
      }
    },

    async download(bucket: string, path: string, downloadOptions?: StorageDownloadOptions): Promise<Uint8Array> {
      const key = toBlobKey(bucket, path);
      const doFetch = options.fetch ?? fetch;
      let bytes: Uint8Array;
      try {
        const url = baseUrl ? `${baseUrl}/${key}` : (await client.head(key, common())).url;
        const res = await doFetch(url);
        if (!res.ok) {
          throw Object.assign(new Error(`Download failed with status ${res.status}`), { status: res.status });
        }
        bytes = new Uint8Array(await res.arrayBuffer());
      } catch (err) {
        if (isNotFound(err)) {
          throw normalizeStorageError(Object.assign(new Error('Not found'), { status: 404 }), { provider: 'vercel-blob', operation: 'download' });
        }
        throw toStorageFailure(err, { provider: 'vercel-blob', operation: 'download' });
      }
      if (downloadOptions?.maxBytes !== undefined && bytes.byteLength > downloadOptions.maxBytes) {
        throw new UploadKitError('Staged file size exceeds maximum allowed bytes', {
          code: 'FILE_TOO_LARGE', status: 400, retryable: false,
        });
      }
      return bytes;
    },

    async healthCheck(): Promise<StorageHealthCheckResult> {
      const start = Date.now();
      try {
        if (client.list) await client.list({ limit: 1, ...common() });
        return { ok: true, latencyMs: Date.now() - start };
      } catch (err) {
        const normalized = normalizeStorageError(err, { provider: 'vercel-blob', operation: 'healthCheck' });
        return { ok: false, latencyMs: Date.now() - start, message: normalized.message };
      }
    },
  };
}
