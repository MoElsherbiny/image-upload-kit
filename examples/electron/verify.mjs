import { _electron as electron } from 'playwright';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { verifyRemote } from './verify-remote.mjs';

async function packaged(target) {
  if (!target) return undefined;
  if (!['builder','forge'].includes(target)) return resolve(target);
  const dir = target === 'builder' ? 'dist/builder' : 'out';
  const files = await readdir(dir, { recursive:true });
  const binary = files.find(file => /[\\/]iuk-electron-example(?:\.exe)?$/.test(file) &&
    (process.platform !== 'darwin' || file.includes('Contents/MacOS/')));
  assert.ok(binary, 'Packaged executable missing in ' + dir);
  return resolve(dir,binary);
}
const executablePath = await packaged(process.argv[2]);
const profile = await mkdtemp(join(tmpdir(), 'electron-consumer-'));
const args = ['--user-data-dir=' + profile, '--test'];
const config = { executablePath, timeout: 120000 };
if (!executablePath) args.unshift('.');
const image = async (name, background) => ({
  name, mimeType:'image/png', buffer: await sharp({
    create: { width: 512, height: 320, channels: 3, background },
  }).png().toBuffer(),
});
const samples = [await image('rose.png','#ea2244'),await image('ocean.png','#205CA1')];
async function run(renderer, verify, env = { ...process.env, IUK_AUTO_SYNC: '0', IUK_ENDPOINT: '' }) {
  const app = await electron.launch({ ...config, env, args:[...args,'--renderer=' + renderer] });
  try {
    const page = await app.firstWindow();
    page.on('pageerror', e => console.error(e.message));
    page.on('console', c => console.log(c.text()));
    page.setDefaultTimeout(60000);
    await page.waitForLoadState();
    console.log(renderer, page.url(), await page.title());
    assert.equal(await page.evaluate(() => typeof globalThis.require), 'undefined');
    await verify(page);
  } finally { await app.close(); }
}
try {
  if (process.env.IUK_TLS_CERT) await verifyRemote(run,profile,samples);
  for (const renderer of ['react','vue','angular','vanilla']) {
    await run(renderer, async page => {
      await page.locator('input').setInputFiles(samples);
      await page.locator('article').nth(1).waitFor({state:'attached'});
      const items = await page.evaluate(() => globalThis.images.list());
      assert.equal(items.length,2);
      assert.notEqual(items[0].blurColor,items[1].blurColor);
      for (const item of items) {
        assert.equal(item.width,512);
        assert.match(item.blurDataUrl,/^data:image\/webp/);
        assert.equal(item.format,'webp');
        assert.ok(item.blurHash && item.srcSet);
      }
      assert.ok(items.every(item => !item.storagePath && item.state === 'local'));
      await page.locator('img').evaluateAll(imgs => Promise.all(imgs.map(img => img.decode())));
    });
    await run(renderer, async page => {
      await page.locator('article').nth(1).waitFor({state:'attached'});
      await page.getByText('Remove').first().click();
      await page.locator('article').nth(1).waitFor({state:'detached'});
      await page.getByText('Remove').click();
      await page.locator('article').waitFor({state:'detached'});
    });
    console.log(renderer + ' passed');
  }
  if (executablePath) await new Promise((ok,fail) => {
    const child = spawn(executablePath,[...args,'--smoke'],{stdio:'inherit',windowsHide:true,timeout:180000});
    child.once('error',fail);
    child.once('exit', code => code === 0 ? ok() : fail(new Error('Smoke exited ' + code)));
  });
} finally {
  await rm(profile,{recursive:true,force:true,maxRetries:5});
}
