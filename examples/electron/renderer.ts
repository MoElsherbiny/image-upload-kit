import './style.css';
import type { DesktopBridge, DesktopImage } from 'img-upload-kit/electron';
import { createElectronUploader } from 'img-upload-kit/electron/renderer';
import { uploadAsset, uploadResumable, uploadMultipart } from 'img-upload-kit/client';
import { mountPicker } from './picker';

declare global {
  interface Window {
    images: DesktopBridge;
    example: { options(): Promise<{ renderer: string; origin: string; smoke: boolean }>; passed(): void };
  }
}
const { renderer, origin, smoke } = await window.example.options();
const api = window.images;
const { uploader } = createElectronUploader(api);
const status = document.querySelector('p')!;
const gallery = document.querySelector('section')!;
const controls = document.querySelector('header')!;
const destination = document.createElement('select');
destination.setAttribute('aria-label', 'Destination');
destination.add(new Option('On this device', 'local'));
if (origin) {
  for (const mode of ['direct','presigned','resumable','multipart'])
    destination.add(new Option('Upload · ' + mode, mode));
}
controls.append(destination);
const fail = (error: unknown) => { status.textContent = String(error); };
function button(title: string, action: () => Promise<unknown>) {
  const el = document.createElement('button');
  el.textContent = title;
  el.onclick = () => action().catch(fail);
  return el;
}
const remoteImages: DesktopImage[] = [];
let version = 0;
async function refresh() {
  const current = ++version;
  const assets = await api.list();
  if (current !== version) return;
  gallery.replaceChildren();
  for (const item of [...assets, ...remoteImages]) {
    const tile = document.createElement('article');
    tile.dataset.id = item.id;
    tile.style.backgroundColor = item.blurColor;
    tile.style.backgroundImage = 'url("' + item.blurDataUrl + '")';
    const img = new Image();
    img.alt = item.altText ?? 'Saved photo';
    img.src = item.url;
    const bar = document.createElement('footer');
    const info = document.createElement('span');
    info.textContent = item.width + ' × ' + item.height + ' · ' + item.state;
    bar.append(info);
    if (item.id) {
      if (origin && item.state !== 'synced') {
        const active = ['sending','queued'].includes(item.state);
        bar.append(button(active ? 'Cancel' : 'Upload', () =>
          active ? api.cancel(item.id) : api.upload(item.id)));
      }
      bar.append(button('Remove', () => api.remove(item.id)));
    }
    tile.append(img, bar);
    gallery.append(tile);
  }
}
const unsubscribe = api.subscribe(() => void refresh().catch(fail));
window.addEventListener('pagehide', unsubscribe, { once: true });
let pending = Promise.resolve();
await mountPicker(renderer, files => {
  const mode = destination.value;
  for (const file of files) {
    const row = document.createElement('div');
    const controller = new AbortController();
    const signal = controller.signal;
    row.append(file.name, button('Cancel', async () => { controller.abort(); row.remove(); }));
    gallery.before(row);
    pending = pending.then(async () => {
      if (signal.aborted) return;
      try {
        const onUploadProgress = (p: number) => { status.textContent = file.name + ' · ' + p + '%'; };
        if (mode !== 'local') {
          const onProgress = (event: { percent: number }) => onUploadProgress(event.percent);
          const result = mode === 'multipart'
            ? (await uploadMultipart(origin + '/parts', file, {
              path: file.name, contentType: file.type, signal, onProgress,
            })).image
            : mode === 'resumable' ? await uploadResumable(origin + '/chunks', file, { signal, onProgress })
            : await uploadAsset(file, { quality: 85, outputFormat: 'webp' }, {
              endpoint: origin + '/upload', mode: mode === 'presigned' ? mode : 'direct', signal, onUploadProgress,
            });
          if (!result?.blurDataUrl) throw new Error('Backend did not return an optimized image');
          remoteImages.push({ ...result, id: '', state: 'synced' });
        } else await uploader(file, { signal, onUploadProgress });
        await refresh();
        status.textContent = mode !== 'local' ? 'Uploaded' : 'Saved on this device';
      } catch (err) { if (!signal.aborted) fail(err); }
      finally { row.remove(); }
    });
  }
});
await refresh();
if (smoke) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const blob = await new Promise<Blob>(resolve => canvas.toBlob(b => resolve(b!)));
  const image = await uploader(new File([blob], 'fixture.png', { type: 'image/png' }));
  const probe = new Image();
  probe.src = image.url;
  await probe.decode();
  await api.remove(image.id);
  if (image.blurDataUrl && image.blurColor && image.width === 64) window.example.passed();
}
