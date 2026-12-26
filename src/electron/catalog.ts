import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createLocalFsStorageAdapter } from '../storage/localFsAdapter';
import { isImageId, type DesktopImage } from './index';
import type { UploadedImageData } from '../types/upload';

export interface Asset {
  id: string;
  objectId: string;
  owner: string;
  data: UploadedImageData;
  digest: string;
  fingerprint: string;
  state: DesktopImage['state'];
  job?: { id: string; destination: string; auto: boolean; attempts: number; next: number };
  remoteUrl?: string;
}
export interface DesktopStore {
  load(): Promise<Asset[]>;
  commit(assets: Asset[]): Promise<void>;
}

export function createFileStore(root: string): DesktopStore {
  const file = join(root, 'catalog.json');
  return {
    async load() {
      let raw: string;
      try { raw = await readFile(file, 'utf8'); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e; }
      const doc = JSON.parse(raw);
      if (doc.version !== 1 || !Array.isArray(doc.assets)) throw new Error('INVALID_CATALOG');
      return doc.assets;
    },
    async commit(assets) {
      await mkdir(root, { recursive: true });
      const temp = file + '.' + randomUUID();
      try {
        await writeFile(temp, JSON.stringify({ version: 1, assets }), { flag: 'wx', mode: 0o600, flush: true });
        await rename(temp, file);
      } finally { await rm(temp, { force: true }); }
    },
  };
}

export function view(asset: Asset): DesktopImage {
  const { id, state, data, remoteUrl } = asset;
  const url = 'iuk-media://images/' + id;
  const variants = data.variants?.map((v, i) => ({
    width: v.width, height: v.height, size: v.size, url: url + '/' + i,
  }));
  return {
    id, state, remoteUrl, url, width: data.width, height: data.height, size: data.size,
    format: data.format, uploadedAt: data.uploadedAt, originalSize: data.originalSize,
    blurDataUrl: data.blurDataUrl, blurColor: data.blurColor, blurHash: data.blurHash,
    deduplicated: data.deduplicated, contentHash: data.contentHash, altText: data.altText, preset: data.preset, variants,
    srcSet: variants?.map(v => v.url + ' ' + v.width + 'w').join(', '),
  };
}

/** One writer per profile. Serialize read/modify/commit and publish only committed snapshots. */
export class Catalog {
  private pending = Promise.resolve();
  private items: Asset[] = [];
  private store: DesktopStore;
  readonly media: string;
  constructor(root: string, store?: DesktopStore) {
    this.media = join(root, 'objects');
    this.store = store ?? createFileStore(root);
  }
  async open() {
    const assets = await this.store.load();
    if (assets.some(a => !isImageId(a.id) || !isImageId(a.objectId) || !a.data?.storagePath ||
      !a.data.bucket || !a.owner || (a.job && !isImageId(a.job.id)))) throw new Error('INVALID_CATALOG');
    this.items = assets;
    await mkdir(this.media, { recursive: true });
    // This directory is reserved exclusively for SDK staging and committed objects.
    for (const dir of await readdir(this.media, { withFileTypes: true })) {
      if (dir.isDirectory() && isImageId(dir.name) && !assets.some(a => a.objectId === dir.name))
        await this.discard(dir.name);
    }
  }
  list(owner: string) { return this.items.filter(a => a.owner === owner); }
  change<T>(fn: (items: Asset[]) => T): Promise<T> {
    const done = this.pending.then(async () => {
      const copy = structuredClone(this.items);
      const result = fn(copy);
      await this.store.commit(copy);
      this.items = copy;
      return result;
    });
    this.pending = done.then(() => undefined, () => undefined);
    return done;
  }
  directory(id: string) {
    if (!isImageId(id)) throw new Error('INVALID_ID');
    return join(this.media, id);
  }
  async discard(id: string) {
    if (!this.items.some(a => a.objectId === id))
      await rm(this.directory(id), { recursive: true, force: true });
  }
  async read(asset: Asset, variant?: number) {
    const file = variant === undefined ? asset.data : asset.data.variants?.[variant];
    if (!file?.storagePath || !asset.data.bucket) throw new Error('NOT_FOUND');
    const storage = createLocalFsStorageAdapter({ rootDir: this.media });
    return storage.download(asset.objectId, asset.data.bucket + '/' + file.storagePath, { maxBytes: file.size });
  }
}
