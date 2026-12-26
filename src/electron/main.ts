import { randomUUID } from 'node:crypto';
import { join, isAbsolute } from 'node:path';
import { Catalog, type Asset, type DesktopStore, view } from './catalog';
import { SyncQueue, type SyncTransport, digest, enqueue } from './sync';
import { IMAGE_CHANNEL, type ImageRequest, isImageId } from './index';
import type { WorkerJob, ProcessingSettings } from './worker';
import type { UploadedImageData } from '../types/upload';

export * from './worker';
export * from './sync';
export { type Asset, type DesktopStore, createFileStore } from './catalog';

export interface DesktopOptions {
  root: string;
  owner(): string | undefined;
  process(job: WorkerJob, signal: AbortSignal): Promise<UploadedImageData>;
  settings?: ProcessingSettings;
  presets?: readonly string[];
  maxBytes?: number;
  maxQueuedBytes?: number;
  maxJobs?: number;
  deduplicate?: boolean;
  store?: DesktopStore;
  sync?: SyncTransport;
  automatic?: () => boolean;
  changed?: () => void;
}

function request(value: unknown, config: DesktopOptions) {
  const r = value as ImageRequest;
  if (!r || !isImageId(r.requestId) || !(r.bytes instanceof Uint8Array) ||
    !r.bytes.length || r.bytes.buffer.byteLength > (config.maxBytes ?? 10485760) ||
    typeof r.type !== 'string' || !/^image\/(jpeg|png|webp|avif|gif)$/.test(r.type) ||
    (r.preset !== undefined && !config.presets?.includes(r.preset)) ||
    (r.quality !== undefined && (!Number.isInteger(r.quality) || r.quality < 1 || r.quality > 100)) ||
    (r.outputFormat !== undefined && !['jpeg','webp','avif','png'].includes(r.outputFormat)) ||
    (r.altText !== undefined && (typeof r.altText !== 'string' || r.altText.length > 1024)))
    throw new Error('INVALID_IMAGE');
  const { requestId, bytes, type, preset, quality, outputFormat, altText } = r;
  return { requestId, bytes, type, preset, quality, outputFormat, altText };
}

export async function createDesktopLibrary(config: DesktopOptions) {
  if (!isAbsolute(config.root)) throw new Error('ABSOLUTE_ROOT_REQUIRED');
  const catalog = new Catalog(join(config.root, 'img-upload-kit'), config.store);
  await catalog.open();
  const changed = () => {
    try { config.changed?.(); } catch { /* A closing window cannot invalidate a committed change. */ }
  };
  const automatic = () => config.automatic?.() === true;
  const queue = new SyncQueue(catalog, { ...config, automatic, changed });
  const tasks = new Map<string, { owner: string; controller: AbortController }>();
  let tail = Promise.resolve();
  let reserved = 0;
  let disposed = false;
  function current() {
    const user = config.owner();
    if (!user || disposed) throw new Error('FORBIDDEN');
    return user;
  }
  async function save(r: ImageRequest, owner: string, signal: AbortSignal) {
    const { bytes, preset, type, quality, outputFormat, altText } = r;
    const fingerprint = digest(Buffer.from(JSON.stringify([digest(bytes), preset, type, quality, outputFormat, config.settings])));
    const check = () => {
      signal.throwIfAborted();
      if (current() !== owner) throw new Error('FORBIDDEN');
    };
    check();
    const existing = config.deduplicate && catalog.list(owner).find(a => a.fingerprint === fingerprint);
    const objectId = existing ? existing.objectId : randomUUID();
    try {
      const data = existing ? { ...existing.data, altText, deduplicated: true } :
        await config.process({ directory: catalog.directory(objectId), request: r, settings: config.settings ?? {} }, signal);
      check();
      const asset: Asset = {
        owner, objectId, id: randomUUID(), data, fingerprint, state: 'local', digest: '',
      };
      asset.digest = digest(await catalog.read(asset));
      if (automatic() && config.sync) enqueue(asset, config.sync, true);
      await catalog.change(items => {
        check();
        if (existing && !items.some(a => a.objectId === objectId)) throw new Error('SOURCE_CHANGED');
        items.push(asset);
      });
      changed();
      queue.wake();
      return view(asset);
    } catch (error) {
      await catalog.discard(objectId);
      throw error;
    }
  }
  queue.wake();
  return {
    async run(action: string, value?: unknown) {
      const owner = current();
      if (action === 'list') return catalog.list(owner).map(view);
      if (!['save','cancel','remove','upload'].includes(action)) throw new Error('UNSUPPORTED_OPERATION');
      if (action === 'save') {
        const r = request(value, config);
        if (tasks.has(r.requestId) || tasks.size >= (config.maxJobs ?? 32) ||
            reserved + r.bytes.buffer.byteLength > (config.maxQueuedBytes ?? 64 * 1024 ** 2))
          throw new Error('QUEUE_FULL');
        const controller = new AbortController();
        tasks.set(r.requestId, { owner, controller });
        reserved += r.bytes.buffer.byteLength;
        const pending = tail.then(() => save(r, owner, controller.signal));
        tail = pending.then(() => undefined, () => undefined);
        try { return await pending; }
        finally { tasks.delete(r.requestId); reserved -= r.bytes.buffer.byteLength; }
      }
      if (!isImageId(value)) throw new Error('INVALID_ID');
      const task = tasks.get(value);
      if (action === 'cancel' && task?.owner === owner) { task.controller.abort(); return; }
      const result = await catalog.change(items => {
        const asset = items.find(a => a.id === value && a.owner === owner);
        if (!asset || current() !== owner) throw new Error('NOT_FOUND');
        if (action === 'upload' && config.sync) enqueue(asset, config.sync, false);
        else if (action === 'cancel') {
          queue.cancel(value);
          if (asset.state === 'sending') asset.state = 'unconfirmed';
          if (asset.state === 'queued') { asset.state = 'local'; delete asset.job; }
        } else if (action === 'remove') {
          if (asset.state === 'sending' || asset.state === 'unconfirmed') throw new Error('RECONCILE_FIRST');
          queue.cancel(value);
          items.splice(items.indexOf(asset), 1);
        } else throw new Error('UNSUPPORTED_OPERATION');
        return asset;
      });
      if (action === 'remove') await catalog.discard(result.objectId);
      changed();
      queue.wake();
      if (action === 'upload') return view(result);
    },
    /** Host-only resolution after a human or service has checked the destination. */
    async reconcile(id: string, remoteUrl: string | null) {
      const owner = current();
      await catalog.change(items => {
        const asset = items.find(item => item.id === id && item.owner === owner);
        if (current() !== owner || asset?.state !== 'unconfirmed') throw new Error('NOT_UNCONFIRMED');
        if (remoteUrl !== null) {
          const url = new URL(remoteUrl);
          if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
            throw new Error('INVALID_RECEIPT');
          asset.remoteUrl = url.href;
          asset.state = 'synced';
        } else {
          asset.state = 'local';
          delete asset.job;
        }
      });
      changed();
    },
    async media(url: string) {
      const match = /^iuk-media:\/\/images\/([a-f0-9-]+)(?:\/(\d+))?$/.exec(url);
      if (!match) throw new Error('NOT_FOUND');
      const owner = current();
      const asset = catalog.list(owner).find(a => a.id === match[1]);
      if (!asset) throw new Error('NOT_FOUND');
      const bytes = await catalog.read(asset, match[2] === undefined ? undefined : Number(match[2]));
      if (current() !== owner) throw new Error('FORBIDDEN');
      return new Response(new Uint8Array(bytes), { headers: {
        'Content-Type': 'image/' + asset.data.format, 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'",
      } });
    },
    refresh() {
      for (const task of tasks.values()) if (task.owner !== config.owner()) task.controller.abort();
      queue.refresh();
      changed();
    },
    dispose() {
      disposed = true;
      queue.stop();
      for (const task of tasks.values()) task.controller.abort();
    },
  };
}

interface Sender {
  sender: { id: number; mainFrame: unknown };
  senderFrame: { url: string } | null;
}
interface MainPort {
  handle(channel: string, fn: (event: Sender, action: string, payload: unknown) => Promise<unknown>): unknown;
  removeHandler(channel: string): unknown;
}

export function registerImageHandlers(
  ipc: MainPort,
  library: Awaited<ReturnType<typeof createDesktopLibrary>>,
  trusted: (webContentsId: number, url: URL) => boolean,
) {
  ipc.handle(IMAGE_CHANNEL, async (event, action, payload) => {
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame ||
        !trusted(event.sender.id, new URL(event.senderFrame.url))) throw new Error('FORBIDDEN');
    try { return await library.run(action, payload); }
    catch (e) {
      const code = e instanceof Error ? e.message : '';
      throw new Error(/^[A-Z_]{3,40}$/.test(code) ? code : 'IMAGE_OPERATION_FAILED');
    }
  });
  return () => { ipc.removeHandler(IMAGE_CHANNEL); library.dispose(); };
}
