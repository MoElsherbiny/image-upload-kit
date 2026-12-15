/** The part of a Node `Writable` this adapter needs from `file.createWriteStream()`. */
export interface GcsWritableLike {
  once(event: 'finish', listener: () => void): unknown;
  once(event: 'error', listener: (err: Error) => void): unknown;
  end(data: Buffer | Uint8Array): unknown;
  destroy(err?: Error): unknown;
}

/** Minimal structural view of a `@google-cloud/storage` `File`. */
export interface GcsFileLike {
  createWriteStream(options: {
    resumable?: boolean;
    contentType?: string;
    metadata?: { cacheControl?: string; metadata?: Record<string, string> };
    preconditionOpts?: { ifGenerationMatch?: number | string };
  }): GcsWritableLike;
  delete(options?: { ignoreNotFound?: boolean }): Promise<unknown>;
  exists(): Promise<[boolean]>;
  getMetadata(): Promise<[{ size?: string | number; contentType?: string }, ...unknown[]]>;
  download(): Promise<[Buffer | Uint8Array]>;
  publicUrl(): string;
  getSignedUrl?(config: { version: 'v4'; action: 'read'; expires: number }): Promise<[string]>;
}

/** What `bucket.getFiles()` returns for each object. */
export interface GcsListedFileLike {
  name: string;
  metadata?: { size?: string | number; timeCreated?: string };
}

export interface GcsBucketLike {
  file(name: string): GcsFileLike;
  getFiles?(query: {
    prefix?: string;
    maxResults?: number;
    pageToken?: string;
    autoPaginate: false;
  }): Promise<[GcsListedFileLike[], ({ pageToken?: string } | null | undefined), ...unknown[]]>;
}

/**
 * Minimal structural interface matching `Storage` from `@google-cloud/storage`.
 * Pass `new Storage()` directly; no runtime dependency is added.
 */
export interface GcsClientLike {
  bucket(name: string): GcsBucketLike;
}

export interface GcsStorageAdapterOptions {
  /**
   * Public base URL for objects, e.g. a CDN or a custom domain mapped to the bucket.
   * Used by `getPublicUrl` and `parseUrl`. Defaults to `https://storage.googleapis.com/<bucket>/<path>`.
   */
  publicBaseUrl?: string;
  /** Bucket probed by `healthCheck` (needs object-list permission). Without it `healthCheck` does not call GCS. */
  healthCheckBucket?: string;
}
