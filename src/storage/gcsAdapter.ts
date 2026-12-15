import { UploadKitError } from '../types/errors';
import type {
  GcsClientLike, GcsFileLike, GcsStorageAdapterOptions, GcsWritableLike,
} from './gcsTypes';
import { normalizeStorageError, sanitizeStorageKey, toStorageFailure } from './errorNormalizer';
import {
  type StorageAdapter, type StorageDownloadOptions, type StorageHealthCheckResult,
  type StorageListOptions, type StoragePaginatedListResult, type StoragePresignedDownloadOptions,
  type StoragePresignedDownloadResult, type StorageUploadParams, type StorageUploadResult,
  toPaginatedListResult, validateStorageMetadata,
} from './types';

const GCS_HOST = 'storage.googleapis.com';
const DEFAULT_SIGNED_URL_SECONDS = 300;

function statusOf(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const shape = err as { status?: unknown; statusCode?: unknown; code?: unknown };
  const raw = shape.status ?? shape.statusCode ?? shape.code;
  return typeof raw === 'number' ? raw : undefined;
}

const isNotFound = (err: unknown): boolean => statusOf(err) === 404;
const isPreconditionFailed = (err: unknown): boolean => statusOf(err) === 412;

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
}

/** Streams the bytes so an `AbortSignal` can destroy the request mid-flight. */
function writeObject(
  stream: GcsWritableLike,
  data: Buffer | Uint8Array,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      stream.destroy(abortError(signal as AbortSignal));
    };
    const cleanup = (): void => signal?.removeEventListener('abort', onAbort);
    stream.once('error', (err) => {
      cleanup();
      reject(signal?.aborted ? abortError(signal) : err);
    });
    stream.once('finish', () => {
      cleanup();
      resolve();
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    stream.end(data);
  });
}

/**
 * Plug in a `@google-cloud/storage` `Storage` client as a `StorageAdapter`.
 *
 * ```ts
 * import { Storage } from '@google-cloud/storage';
 * const storage = createGcsStorageAdapter(new Storage());
 * ```
 */
export function createGcsStorageAdapter(
  client: GcsClientLike,
  options: GcsStorageAdapterOptions = {},
): StorageAdapter {
  const baseUrl = options.publicBaseUrl?.replace(/\/+$/, '');
  const fileOf = (bucket: string, path: string): GcsFileLike =>
    client.bucket(sanitizeStorageKey(bucket, 'GCS')).file(sanitizeStorageKey(path, 'GCS'));

  function parseUrl(url: string): { bucket?: string; path: string } | null {
    try {
      const parsed = new URL(url);
      const segments = decodeURIComponent(parsed.pathname).split('/').filter(Boolean);
      if (baseUrl && parsed.origin === new URL(baseUrl).origin) {
        const basePath = new URL(baseUrl).pathname.split('/').filter(Boolean).length;
        const rest = segments.slice(basePath);
        return rest.length ? { path: sanitizeStorageKey(rest.join('/'), 'GCS') } : null;
      }
      if (parsed.protocol !== 'https:') return null;
      if (parsed.hostname === GCS_HOST) {
        const [bucket, ...rest] = segments;
        return bucket && rest.length ? { bucket, path: sanitizeStorageKey(rest.join('/'), 'GCS') } : null;
      }
      if (parsed.hostname.endsWith(`.${GCS_HOST}`) && segments.length) {
        const bucket = parsed.hostname.slice(0, -(GCS_HOST.length + 1));
        return { bucket, path: sanitizeStorageKey(segments.join('/'), 'GCS') };
      }
      return null;
    } catch {
      return null;
    }
  }

  async function sizeOf(file: GcsFileLike): Promise<number | null> {
    try {
      const [meta] = await file.getMetadata();
      return Number(meta.size ?? 0);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  return {
    async upload(params: StorageUploadParams): Promise<StorageUploadResult> {
      const file = fileOf(params.bucket, params.path);
      validateStorageMetadata(params.metadata);
      if (params.signal?.aborted) throw abortError(params.signal);
      try {
        const stream = file.createWriteStream({
          resumable: false,
          contentType: params.contentType,
          metadata: {
            ...(params.cacheControl ? { cacheControl: params.cacheControl } : {}),
            ...(params.metadata ? { metadata: params.metadata } : {}),
          },
          ...(params.upsert === false ? { preconditionOpts: { ifGenerationMatch: 0 } } : {}),
        });
        await writeObject(stream, params.data, params.signal);
        return {
          bucket: params.bucket,
          path: sanitizeStorageKey(params.path, 'GCS'),
          url: baseUrl ? `${baseUrl}/${encodeURI(sanitizeStorageKey(params.path, 'GCS'))}` : file.publicUrl(),
        };
      } catch (err) {
        if (params.upsert === false && isPreconditionFailed(err)) {
          throw Object.assign(new Error(`Object already exists at ${params.bucket}/${params.path}`), { code: 'EEXIST' });
        }
        throw toStorageFailure(err, { provider: 'gcs', operation: 'upload' });
      }
    },

    async delete(bucket: string, path: string): Promise<void> {
      try {
        await fileOf(bucket, path).delete({ ignoreNotFound: true });
      } catch (err) {
        throw toStorageFailure(err, { provider: 'gcs', operation: 'delete' });
      }
    },

    async exists(bucket: string, path: string): Promise<boolean> {
      try {
        const [found] = await fileOf(bucket, path).exists();
        return found;
      } catch (err) {
        throw toStorageFailure(err, { provider: 'gcs', operation: 'exists' });
      }
    },

    async stat(bucket: string, path: string) {
      try {
        const [meta] = await fileOf(bucket, path).getMetadata();
        return { size: Number(meta.size ?? 0), ...(meta.contentType ? { contentType: meta.contentType } : {}) };
      } catch (err) {
        if (isNotFound(err)) return null;
        throw toStorageFailure(err, { provider: 'gcs', operation: 'stat' });
      }
    },

    async getPublicUrl(bucket: string, path: string): Promise<string> {
      const file = fileOf(bucket, path);
      return baseUrl ? `${baseUrl}/${encodeURI(sanitizeStorageKey(path, 'GCS'))}` : file.publicUrl();
    },

    async list(bucket: string, folder?: string, listOptions?: StorageListOptions): Promise<StoragePaginatedListResult> {
      const gcsBucket = client.bucket(sanitizeStorageKey(bucket, 'GCS'));
      if (!gcsBucket.getFiles) return toPaginatedListResult([]);
      const prefix = folder ? `${sanitizeStorageKey(folder, 'GCS')}/` : '';
      try {
        const [files, next] = await gcsBucket.getFiles({
          autoPaginate: false,
          ...(prefix ? { prefix } : {}),
          ...(listOptions?.limit !== undefined ? { maxResults: listOptions.limit } : {}),
          ...(listOptions?.cursor ? { pageToken: listOptions.cursor } : {}),
        });
        const entries = files
          .filter((f) => !f.name.endsWith('/'))
          .map((f) => ({
            name: f.name.slice(prefix.length),
            id: f.name,
            size: Number(f.metadata?.size ?? 0),
            ...(f.metadata?.timeCreated ? { createdAt: new Date(f.metadata.timeCreated).toISOString() } : {}),
          }));
        return toPaginatedListResult(entries, next?.pageToken);
      } catch (err) {
        throw toStorageFailure(err, { provider: 'gcs', operation: 'list' });
      }
    },

    parseUrl,

    async deleteByUrl(url: string): Promise<boolean> {
      const parsed = parseUrl(url);
      if (!parsed?.bucket) return false;
      try {
        const file = fileOf(parsed.bucket, parsed.path);
        const [found] = await file.exists();
        if (!found) return false;
        await file.delete({ ignoreNotFound: true });
        return true;
      } catch (err) {
        throw toStorageFailure(err, { provider: 'gcs', operation: 'delete' });
      }
    },

    async download(bucket: string, path: string, downloadOptions?: StorageDownloadOptions): Promise<Uint8Array> {
      const file = fileOf(bucket, path);
      let bytes: Uint8Array;
      try {
        if (downloadOptions?.maxBytes !== undefined) {
          const size = await sizeOf(file);
          if (size === null) throw Object.assign(new Error('Not found'), { status: 404 });
          if (size > downloadOptions.maxBytes) {
            throw new UploadKitError('Staged file size exceeds maximum allowed bytes', {
              code: 'FILE_TOO_LARGE', status: 400, retryable: false,
            });
          }
        }
        const [data] = await file.download();
        bytes = new Uint8Array(data);
      } catch (err) {
        if (err instanceof UploadKitError) throw err;
        throw toStorageFailure(err, { provider: 'gcs', operation: 'download' });
      }
      if (downloadOptions?.maxBytes !== undefined && bytes.byteLength > downloadOptions.maxBytes) {
        throw new UploadKitError('Staged file size exceeds maximum allowed bytes', {
          code: 'FILE_TOO_LARGE', status: 400, retryable: false,
        });
      }
      return bytes;
    },

    async createPresignedDownload(
      bucket: string,
      path: string,
      presignOptions?: StoragePresignedDownloadOptions,
    ): Promise<StoragePresignedDownloadResult> {
      const file = fileOf(bucket, path);
      if (!file.getSignedUrl) throw new Error('GCS file does not support getSignedUrl');
      const seconds = presignOptions?.expiresInSeconds ?? DEFAULT_SIGNED_URL_SECONDS;
      const expires = Date.now() + seconds * 1000;
      try {
        const [url] = await file.getSignedUrl({ version: 'v4', action: 'read', expires });
        return { url, expiresAt: new Date(expires).toISOString() };
      } catch (err) {
        throw toStorageFailure(err, { provider: 'gcs', operation: 'createPresignedDownload' });
      }
    },

    async healthCheck(): Promise<StorageHealthCheckResult> {
      const start = Date.now();
      const bucket = options.healthCheckBucket;
      if (!bucket) {
        return { ok: true, latencyMs: 0, message: 'No healthCheckBucket configured; GCS was not contacted' };
      }
      try {
        await client.bucket(bucket).getFiles?.({ autoPaginate: false, maxResults: 1 });
        return { ok: true, latencyMs: Date.now() - start };
      } catch (err) {
        const normalized = normalizeStorageError(err, { provider: 'gcs', operation: 'healthCheck' });
        return { ok: false, latencyMs: Date.now() - start, message: normalized.message };
      }
    },
  };
}
