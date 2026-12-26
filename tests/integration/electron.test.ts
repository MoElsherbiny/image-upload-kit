import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TransferError, createDesktopLibrary, processDesktopImage, registerImageHandlers,
  type DesktopOptions, type SyncTransport } from '../../src/electron/main';
import { createImageBridge } from '../../src/electron/preload';
import { createElectronUploader } from '../../src/electron/renderer';
import type { DesktopImage } from '../../src/electron';
import { createImageUploader } from '../../src/server';
import { createMemoryStorageAdapter } from '../../src/storage';
import { createMultipartUploadHandler } from '../../src/server/handler';
import { uploadMultipart } from '../../src/client';

let root: string;
let owner = 'first';
let bytes: Uint8Array;
type Library = Awaited<ReturnType<typeof createDesktopLibrary>>;
const libraries: Library[] = [];
async function open(overrides: Partial<DesktopOptions> = {}) {
  const library = await createDesktopLibrary({
    root, owner: () => owner, process: processDesktopImage,
    settings: { outputFormat: 'webp', quality: 85, variantWidths: [32], includeBlurHash: true },
    ...overrides,
  });
  libraries.push(library);
  return library;
}
const request = () => ({ bytes, type:'image/png', requestId: randomUUID() });
const save = (library: Library) => library.run('save', request()) as Promise<DesktopImage>;
const list = (library: Library) => library.run('list') as Promise<DesktopImage[]>;
beforeEach(async () => {
  owner = 'first';
  root = await mkdtemp(join(tmpdir(), 'iuk-electron-'));
  bytes = new Uint8Array(await sharp({ create: { width:128,height:64,channels:3,background:'#e43040' } }).png().toBuffer());
});
afterEach(async () => {
  for (const lib of libraries.splice(0)) lib.dispose();
  await rm(root,{recursive:true,force:true});
});

it('keeps distinct references, previews, variants and stable IDs through a restart', async () => {
  const first = await open({ deduplicate:true });
  const [a,b] = await Promise.all([save(first),save(first)]);
  expect(a.id).not.toBe(b.id);
  expect(b.deduplicated).toBe(true);
  expect(a.blurDataUrl).toMatch(/^data:image\/webp;base64,/);
  expect(a.blurColor).toMatch(/^#[0-9a-f]{6}$/i);
  expect(a.blurHash).toBeTruthy();
  expect(a.storagePath).toBeUndefined();
  first.dispose();
  const second = await open();
  expect(await list(second)).toHaveLength(2);
  await second.run('remove',a.id);
  await expect(second.media(a.url)).rejects.toThrow();
  const meta = await sharp(await (await second.media(b.url)).arrayBuffer()).metadata();
  expect(meta).toMatchObject({width:128,height:64,format:'webp'});
  expect((await second.media(b.variants![0].url)).ok).toBe(true);
  owner = 'second';
  expect(await list(second)).toEqual([]);
  await expect(second.media(b.url)).rejects.toThrow();
  await expect(second.run('remove',b.id)).rejects.toThrow();
  owner = 'first';
  await second.run('remove',b.id);
  expect(await readdir(join(root,'img-upload-kit','objects'))).toEqual([]);
});

it('checks bridge payloads, filters IPC events and rejects untrusted frames', async () => {
  const library = await open();
  const port = { handle:vi.fn(), removeHandler:vi.fn() };
  const dispose = registerImageHandlers(port, library, id => id === 1);
  const handler = port.handle.mock.calls[0][1];
  const frame = { url:'app://desktop/' };
  const sender = { id:1, mainFrame:frame };
  await expect(handler({sender,senderFrame:{...frame}},'list')).rejects.toThrow('FORBIDDEN');
  await expect(library.run('save',{...request(), preset:'../../'})).rejects.toThrow();
  await expect(library.run('save',{...request(), bytes:new Uint8Array(20)})).rejects.toThrow();
  await expect(library.media('file:///tmp/file')).rejects.toThrow();
  const ipc = { on:vi.fn(), removeListener:vi.fn(),
    invoke: (_: string, action: string, input: unknown) => handler({sender,senderFrame:frame},action,input) };
  const bridge = createImageBridge(ipc);
  const listener = vi.fn();
  const off = bridge.subscribe(listener);
  ipc.on.mock.calls[0][1]({ sender });
  expect(listener).toHaveBeenCalledWith();
  off();
  expect(ipc.removeListener).toHaveBeenCalled();
  const {uploader,customDeleter} = createElectronUploader(bridge);
  const image = await uploader(new File([new Uint8Array(bytes)],'photo.png',{type:'image/png'}));
  await customDeleter(image);
  expect(await bridge.list()).toEqual([]);
  dispose();
  expect(port.removeHandler).toHaveBeenCalled();
});

it('recovers an interrupted upload by receipt without sending twice', async () => {
  const send = vi.fn(async () => { throw new Error('lost reply'); });
  const lookup = vi.fn(async () => ({url:'https://images.example/1'}));
  const sync = { destination:'gallery', send, lookup };
  const first = await open({ sync, automatic:() => true });
  const image = await save(first);
  await first.run('upload',image.id);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  first.dispose();
  const second = await open({sync,automatic:()=>true});
  await vi.waitFor(async () => expect((await list(second))[0].state).toBe('synced'),{timeout:6500});
  expect(send).toHaveBeenCalledTimes(1);
  expect(lookup).toHaveBeenCalledTimes(1);
});

it('requires consent, coalesces manual sends and pauses ambiguous results', async () => {
  const sync: SyncTransport = {destination:'example',send:vi.fn(async () => {throw new Error();})};
  const library = await open({ sync });
  const a = await save(library);
  expect(a.state).toBe('local');
  expect(sync.send).not.toHaveBeenCalled();
  await Promise.all([library.run('upload',a.id),library.run('upload',a.id)]);
  await vi.waitFor(async () => expect((await list(library))[0].state).toBe('unconfirmed'));
  await expect(library.run('upload',a.id)).rejects.toThrow('UPLOAD_UNCONFIRMED');
  expect(sync.send).toHaveBeenCalledTimes(1);
});

it('processes validated multipart staging bytes and returns a complete image', async () => {
  const storage = createMemoryStorageAdapter();
  const route = createMultipartUploadHandler({ storage, imageUploader:createImageUploader({
    storage:createMemoryStorageAdapter(),
  }) });
  const uploaded = await uploadMultipart('https://app.example/upload',bytes,{
    path:'photo.png',contentType:'image/png',
    fetch: async (url,init) => {
      const req = new Request(url,init);
      return route[req.method as 'POST'|'PUT'|'DELETE'](req);
    },
  });
  expect(uploaded.image?.blurDataUrl).toMatch(/^data:image/);
  expect(uploaded.image?.width).toBe(128);
  expect((await storage.list('images','')).items).toHaveLength(0);
});

it('handles 20 ordered selections, isolated failures and display-ready previews', async () => {
  const library = await open({deduplicate:true});
  const results = await Promise.allSettled(Array.from({length:20},(_,i) =>
    library.run('save',{ ...request(), altText:String(i), ...(i === 7 ? {bytes:new Uint8Array(24)} : {}) })));
  expect(results[7].status).toBe('rejected');
  const photos = await list(library);
  expect(photos.map(p => p.altText)).toEqual(Array.from({length:20},(_,i)=>String(i)).filter(i=>i!=='7'));
  expect(new Set(photos.map(p=>p.id)).size).toBe(19);
  expect(photos.every(p=>p.blurColor && p.blurDataUrl && p.blurHash)).toBe(true);
  expect(await readdir(join(root,'img-upload-kit','objects'))).toHaveLength(1);
});

it('enforces limits before starting work, cancels and releases queue capacity', async () => {
  const process = vi.fn<DesktopOptions['process']>(async (job, signal) => {
    if (!job.request.altText) return processDesktopImage(job);
    return new Promise((_,reject) => signal.addEventListener('abort',()=>reject(new Error('stopped'))));
  });
  const lib = await open({ process, maxJobs:1, maxBytes:bytes.length });
  await expect(lib.run('save',{ ...request(), bytes:new Uint8Array(bytes.length + 1) })).rejects.toThrow();
  const item = request();
  const pending = lib.run('save',{ ...item, altText:'cancel' });
  await expect(save(lib)).rejects.toThrow('QUEUE_FULL');
  await lib.run('cancel',item.requestId);
  await expect(pending).rejects.toThrow('stopped');
  expect(await list(lib)).toEqual([]);
  expect((await save(lib)).width).toBe(128);
});

it('does not send a queued item under another account or after automatic sync is turned off', async () => {
  let consent = true;
  const send = vi.fn(async () => ({url:'https://media.example/photo'}));
  const options = { sync:{ destination:'gallery',send }, automatic:()=>consent };
  const first = await open(options);
  const image = await save(first);
  first.dispose();
  consent = false;
  owner = 'second';
  const next = await open(options);
  expect(await list(next)).toEqual([]);
  await expect(next.run('upload',image.id)).rejects.toThrow();
  owner = 'first';
  next.refresh();
  await new Promise(resolve => setTimeout(resolve,30));
  expect(send).not.toHaveBeenCalled();
  await next.run('upload',image.id);
  await vi.waitFor(async () => expect((await list(next))[0].state).toBe('synced'));
  expect(send).toHaveBeenCalledOnce();
});

it('resumes a confirmed authentication failure only after refresh', async () => {
  const send = vi.fn().mockRejectedValueOnce(new TransferError('auth'))
    .mockResolvedValue({url:'https://media.example/photo'});
  const lib = await open({sync:{destination:'gallery',send},automatic:()=>true});
  await save(lib);
  await vi.waitFor(async () => {
    expect(send).toHaveBeenCalledOnce();
    expect((await list(lib))[0].state).toBe('queued');
  });
  lib.refresh();
  await vi.waitFor(async () => expect((await list(lib))[0].state).toBe('synced'));
  expect(send.mock.calls[0][0].jobId).toEqual(send.mock.calls[1][0].jobId);
});

it('requires explicit reconciliation before forgetting an uncertain upload', async () => {
  const lib = await open({sync:{destination:'gallery',send:async () => { throw new Error('lost'); }}});
  const image = await save(lib);
  await lib.run('upload',image.id);
  await vi.waitFor(async () => expect((await list(lib))[0].state).toBe('unconfirmed'));
  await expect(lib.run('remove',image.id)).rejects.toThrow('RECONCILE_FIRST');
  await expect(lib.reconcile(image.id,'https://example.org/upload?secret=token')).rejects.toThrow();
  await lib.reconcile(image.id,'https://example.org/saved');
  expect((await list(lib))[0].remoteUrl).toBe('https://example.org/saved');
  await lib.run('remove',image.id);
});

it('encodes AVIF with independent preview metadata and rejects SVG and invalid quality', async () => {
  const lib = await open();
  const photo = await lib.run('save',{...request(), outputFormat:'avif',quality:88}) as DesktopImage;
  expect(photo.format).toBe('avif');
  expect(photo.blurDataUrl).toMatch(/^data:image\/webp/);
  expect(photo.blurHash).toBeTruthy();
  const response = await lib.media(photo.url);
  expect(response.headers.get('content-type')).toBe('image/avif');
  expect((await sharp(await response.arrayBuffer()).metadata()).format).toBe('heif');
  await expect(lib.run('save',{ ...request(), quality:101 })).rejects.toThrow('INVALID_IMAGE');
  await expect(lib.run('save',{ ...request(), type:'image/svg+xml' })).rejects.toThrow('INVALID_IMAGE');
  expect(await list(lib)).toHaveLength(1);
});

it('never sends a canceled waiting item while a different upload is in flight', async () => {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const send = vi.fn(async () => {
    await blocked;
    return {url:'https://media.example/one'};
  });
  const lib = await open({ sync:{destination:'gallery',send},automatic:()=>true });
  await save(lib);
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  const next = await save(lib);
  await lib.run('cancel',next.id);
  release();
  await vi.waitFor(async () => expect((await list(lib)).map(a=>a.state)).toEqual(['synced','local']));
  expect(send).toHaveBeenCalledOnce();
});
