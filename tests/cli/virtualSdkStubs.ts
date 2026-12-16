/**
 * Minimal ambient module declarations for optional peer SDKs used when
 * compiling CLI-generated storage and framework templates in strict TS tests.
 */
export const VIRTUAL_SDK_STUBS = `
declare module '@aws-sdk/client-s3' {
  export interface S3ClientConfig {
    region?: string; endpoint?: string; forcePathStyle?: boolean;
    credentials?: { accessKeyId: string; secretAccessKey: string };
  }
  export class PutObjectCommand {
    constructor(input: { Bucket: string; Key: string; Body: Buffer | Uint8Array; ContentType: string; CacheControl?: string; Metadata?: Record<string, string>; IfNoneMatch?: string });
  }
  export class DeleteObjectCommand { constructor(input: { Bucket: string; Key: string }); }
  export class GetObjectCommand { constructor(input: { Bucket: string; Key: string }); }
  export class HeadObjectCommand { constructor(input: { Bucket: string; Key: string }); }
  export class S3Client {
    constructor(config: S3ClientConfig);
    send(command: PutObjectCommand | DeleteObjectCommand | HeadObjectCommand): Promise<Record<string, unknown>>;
    send(command: GetObjectCommand): Promise<{ Body?: Uint8Array }>;
  }
}
declare module '@supabase/supabase-js' {
  export interface SupabaseBucket {
    upload(path: string, fileBody: Buffer | Uint8Array, fileOptions?: { contentType?: string; upsert?: boolean; cacheControl?: string; metadata?: Record<string, string> }): Promise<{ data: { path: string } | null; error: { message: string } | null }>;
    remove(paths: string[]): Promise<{ data?: unknown; error: { message: string } | null }>;
    getPublicUrl(path: string): { data: { publicUrl: string } };
  }
  export interface SupabaseClient { storage: { from(bucket: string): SupabaseBucket }; }
  export function createClient(url: string, key: string): SupabaseClient;
}
declare module '@vercel/blob' {
  export interface VercelBlobCommonOptions { token?: string; abortSignal?: AbortSignal; }
  export function put(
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
  export function del(urlOrPathname: string | string[], options?: VercelBlobCommonOptions): Promise<void>;
  export function head(
    urlOrPathname: string,
    options?: VercelBlobCommonOptions,
  ): Promise<{ url: string; pathname: string; size: number; contentType: string }>;
  export function list(
    options?: VercelBlobCommonOptions & { prefix?: string; limit?: number; cursor?: string },
  ): Promise<{
    blobs: Array<{ url: string; pathname: string; size: number; uploadedAt: Date | string }>;
    cursor?: string;
    hasMore: boolean;
  }>;
}
declare module '@google-cloud/storage' {
  export interface GcsWritable {
    once(event: 'finish', listener: () => void): unknown;
    once(event: 'error', listener: (err: Error) => void): unknown;
    end(data: Buffer | Uint8Array): unknown;
    destroy(err?: Error): unknown;
  }
  export interface GcsFile {
    createWriteStream(options: {
      resumable?: boolean;
      contentType?: string;
      metadata?: { cacheControl?: string; metadata?: Record<string, string> };
      preconditionOpts?: { ifGenerationMatch?: number | string };
    }): GcsWritable;
    delete(options?: { ignoreNotFound?: boolean }): Promise<unknown>;
    exists(): Promise<[boolean]>;
    getMetadata(): Promise<[{ size?: string | number; contentType?: string }]>;
    download(): Promise<[Buffer]>;
    publicUrl(): string;
    getSignedUrl(config: { version: 'v4'; action: 'read'; expires: number }): Promise<[string]>;
  }
  export interface GcsBucket {
    file(name: string): GcsFile;
    getFiles(query: { prefix?: string; maxResults?: number; pageToken?: string; autoPaginate: false }): Promise<[Array<{ name: string; metadata?: { size?: string | number; timeCreated?: string } }>, { pageToken?: string } | null]>;
  }
  export class Storage {
    constructor(options?: { projectId?: string });
    bucket(name: string): GcsBucket;
  }
}
declare module 'h3' {
  export interface H3Event { readonly node?: unknown; }
  export function toWebRequest(event: H3Event): Request;
  export function defineEventHandler<T>(handler: (event: H3Event) => T): (event: H3Event) => T;
}
`;
