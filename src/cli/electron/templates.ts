import type { PlannedFile } from '../types/architecture';
import type { DesktopMode, Packager, ElectronProfile } from './profile';

const main = `import { app, ipcMain, protocol, utilityProcess, BrowserWindow } from 'electron';
import { createDesktopLibrary, registerImageHandlers, utilityProcessor, type SyncTransport } from 'img-upload-kit/electron/main';
import { IMAGE_CHANNEL } from 'img-upload-kit/electron';

export async function setupImages(
  window: BrowserWindow, workerPath: string, owner: () => string | undefined,
  trustedPage: string, sync?: SyncTransport, automatic = () => false,
) {
  const library = await createDesktopLibrary({
    root: app.getPath('userData'), owner, sync, automatic,
    process: utilityProcessor(() => utilityProcess.fork(workerPath)),
    settings: { outputFormat: 'webp', quality: 85, includeBlurHash: true },
    changed: () => {
      if (!window.isDestroyed()) window.webContents.send(IMAGE_CHANNEL + ':changed');
    },
  });
  const dispose = registerImageHandlers(ipcMain, library, (id, url) =>
    !window.isDestroyed() && id === window.webContents.id && url.href === trustedPage);
  protocol.handle('iuk-media', request =>
    library.media(request.url).catch(() => new Response(null, { status: 404 })));
  return { refresh: library.refresh, dispose() { protocol.unhandle('iuk-media'); dispose(); } };
}
`;
const preload = `import { contextBridge, ipcRenderer } from 'electron';
import { createImageBridge } from 'img-upload-kit/electron/preload';
contextBridge.exposeInMainWorld('images', createImageBridge(ipcRenderer));
`;
const worker = `import type {} from 'electron';
import { processDesktopImage, type WorkerJob } from 'img-upload-kit/electron/main';
process.parentPort.once('message', async ({ data }: { data: WorkerJob }) => {
  try { process.parentPort.postMessage({ image: await processDesktopImage(data) }); }
  catch { process.parentPort.postMessage({ error: 'PROCESSING_FAILED' }); }
});
`;

export function desktopFiles(mode: DesktopMode, packager: Packager, renderer: ElectronProfile['renderer']) {
  const files: PlannedFile[] = [];
  const add = (name: string, content: string) => files.push({
    relativePath: name, content: content.trim() + '\n', mode: 'create', description: 'Electron ' + name,
  });
  add('iuk-electron.json', JSON.stringify({ mode, packager, renderer }, null, 2));
  const local = mode !== 'remote';
  const remote = mode !== 'local';
  if (local) {
    add('iuk-electron/main.ts', main);
    add('iuk-electron/preload.ts', preload);
    add('iuk-electron/worker.ts', worker);
    add('iuk-electron/unpack.json', JSON.stringify(packager === 'builder' ?
      { asarUnpack: ['**/node_modules/sharp/**/*','**/node_modules/@img/**/*'] } :
      { packagerConfig: { asar: { unpack: '**/node_modules/{sharp,@img}/**/*' } } }, null, 2));
  }
  const imports = [
    local ? "import type { DesktopBridge } from 'img-upload-kit/electron';" : '',
    local ? "import { createElectronUploader } from 'img-upload-kit/electron/renderer';" : '',
    remote ? "import { uploadAsset } from 'img-upload-kit/client';" : '',
  ].filter(Boolean);
  add('iuk-electron/renderer.ts', [...imports,
    local ? "export const localImages = (bridge: DesktopBridge) => createElectronUploader(bridge);" : '',
    remote ? `export function uploadRemote(file: File, endpoint: string) {
  if (new URL(endpoint).protocol !== 'https:') throw new Error('HTTPS required');
  return uploadAsset(file, { quality: 85, outputFormat: 'webp' }, { endpoint });
}` : '',
    `export async function uploadSelection(files: FileList, upload: (file: File) => Promise<unknown>) {
  const results: PromiseSettledResult<unknown>[] = [];
  for (const file of Array.from(files)) {
    try { results.push({ status: 'fulfilled', value: await upload(file) }); }
    catch (reason) { results.push({ status: 'rejected', reason }); }
  }
  return results;
}`,
  ].join('\n'));
  const entry = renderer === 'client' ? 'client' : renderer;
  add('iuk-electron/README.md', [
    '# Electron image integration',
    'Use img-upload-kit/' + entry + ' in the renderer. Pass one file or a FileList to the helpers.',
    'Render blurColor and blurDataUrl until each result.url loads. Keep the selection order.',
    local ? 'Bundle preload.ts as one CommonJS script with only electron external. Bundle worker.ts separately with sharp external. Merge unpack.json into the active packager settings.' : '',
    local ? 'Register iuk-media as a secure standard scheme before ready. After ready, call setupImages(window, workerPath, owner, trustedPage) once before loading the trusted app. Use sandbox and context isolation. Disable Node integration and navigation.' : '',
    local ? 'Use localImages(window.images) as uploader and customDeleter. Call refresh on account or consent changes. Call dispose on shutdown.' : '',
    remote ? 'Call uploadRemote(file, endpoint) with the trusted HTTPS backend. Allow the app origin and configure CSP.' : '',
    mode === 'both' ? 'Pass a receipt-aware SyncTransport and a consent callback to setupImages. Manual upload uses window.images.upload(id). Automatic sync defaults off. See docs/ELECTRON.md for the receipt contract.' : '',
  ].filter(Boolean).join('\n\n'));
  return files;
}
