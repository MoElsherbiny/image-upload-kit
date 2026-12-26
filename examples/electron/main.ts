import { app, BrowserWindow, ipcMain, protocol, utilityProcess, session } from 'electron';
import { X509Certificate } from 'node:crypto';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { IMAGE_CHANNEL } from 'img-upload-kit/electron';
import { createDesktopLibrary, registerImageHandlers, utilityProcessor } from 'img-upload-kit/electron/main';
import { syncClient } from './transport';

protocol.registerSchemesAsPrivileged(['iuk-app','iuk-media'].map(scheme => ({
  scheme, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
})));
const entry = 'iuk-app://desktop/index.html';
const renderer = process.argv.find(s => s.startsWith('--renderer='))?.split('=')[1] ?? 'react';
const endpoint = process.env.IUK_ENDPOINT;
const types: Record<string,string> = { html: 'text/html', css: 'text/css', js: 'text/javascript' };

if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 1020, height: 760, show: !process.argv.some(arg => arg === '--smoke' || arg === '--test'),
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true,
      preload: join(__dirname,'preload.cjs') } });
  const web = win.webContents;
  if (process.argv.includes('--smoke')) {
    web.on('console-message', details => console.error(details.message));
    web.on('did-fail-load', (_event, code, reason) => console.error(code, reason));
  }
  web.setWindowOpenHandler(() => ({ action: 'deny' }));
  web.on('will-navigate', event => event.preventDefault());
  session.defaultSession.setPermissionRequestHandler((_contents,_permission,cb) => cb(false));
  const backend = endpoint && new URL(endpoint);
  if (backend && backend.protocol !== 'https:') throw new Error('HTTPS required');
  const origin = backend ? backend.origin : '';
  const token = process.env.IUK_DEMO_TOKEN;
  if (origin === 'https://127.0.0.1:9443' && token) {
    // Only trust the exact loopback test certificate when running the verification fixture.
    if (process.argv.includes('--test') && process.env.IUK_TLS_CERT) {
      const pin = new X509Certificate(await readFile(process.env.IUK_TLS_CERT)).fingerprint256;
      session.defaultSession.setCertificateVerifyProc(({ hostname, certificate }, callback) => {
        callback(hostname === '127.0.0.1' && new X509Certificate(certificate.data).fingerprint256 === pin ? 0 : -3);
      });
    }
    session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
      const requestHeaders = { ...details.requestHeaders };
      if (new URL(details.url).origin === origin && details.method !== 'OPTIONS')
        requestHeaders.Authorization = 'Bearer ' + token;
      callback({ requestHeaders });
    });
  }
  const library = await createDesktopLibrary({
    root: app.getPath('userData'), owner: () => 'demo',
    settings: { quality: 85, outputFormat: 'webp', includeBlurHash: true, variantWidths: [320,640] },
    process: utilityProcessor(() => utilityProcess.fork(join(__dirname,'worker.cjs'))),
    sync: origin ? syncClient(origin) : undefined,
    automatic: () => process.env.IUK_AUTO_SYNC === '1',
    changed: () => { if (!web.isDestroyed()) web.send(IMAGE_CHANNEL + ':changed'); },
  });
  const dispose = registerImageHandlers(ipcMain, library, (id, url) =>
    !web.isDestroyed() && web.id === id && url.href === entry);
  app.once('will-quit', dispose);
  win.on('closed', () => app.quit());
  protocol.handle('iuk-app', async request => {
    const file = /^iuk-app:\/\/desktop\/(index\.html|assets\/[\w.-]+\.(?:js|css))$/.exec(request.url)?.[1];
    if (!file) return new Response(null,{status:404});
    const bytes = await readFile(join(__dirname,'ui',file));
    return new Response(new Uint8Array(bytes), { headers: {
      'Content-Type': types[file.split('.').pop()!],
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src iuk-media: data: blob: " + origin + "; connect-src 'self' " + origin,
    } });
  });
  protocol.handle('iuk-media', req => library.media(req.url).catch(() => new Response(null,{status:404})));
  ipcMain.handle('example:options', e => {
    if (e.sender !== web || e.senderFrame !== web.mainFrame) throw new Error('FORBIDDEN');
    return { renderer, origin, smoke: process.argv.includes('--smoke') };
  });
  if (process.argv.includes('--smoke')) {
    setTimeout(() => app.exit(2), 120000).unref();
    ipcMain.once('example:passed', e => { if (e.sender === web && e.senderFrame === web.mainFrame) app.exit(0); });
  }
  await win.loadURL(entry);
}).catch(error => { console.error(error); app.exit(1); });
