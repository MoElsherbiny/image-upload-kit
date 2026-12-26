import { fork } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readdir } from 'node:fs/promises';
import assert from 'node:assert/strict';

export async function verifyRemote(run, profile, samples) {
  const receipts = join(profile, 'receipts');
  const env = {
    ...process.env, IUK_RECEIPTS: receipts, IUK_ENDPOINT:'https://127.0.0.1:9443',
    IUK_DEMO_TOKEN:randomUUID(), IUK_DROP_REPLY:'1', IUK_AUTO_SYNC:'0',
  };
  const server = fork('backend.mjs', { env, windowsHide:true });
  const done = once(server,'exit');
  try {
    await Promise.race([once(server,'message'), done.then(() => { throw new Error('Backend failed'); })]);
    delete env.IUK_TLS_KEY;
    await run('vanilla', async page => {
      const status = page.locator('p');
      const input = page.locator('input');
      for (const mode of ['direct','presigned','resumable','multipart']) {
        await page.locator('select').selectOption(mode);
        await status.evaluate(p => { p.textContent = ''; });
        await input.setInputFiles(samples[0]);
        await page.waitForFunction(() => !!globalThis.document.querySelector('p').textContent && !globalThis.document.querySelector('main > div'));
        assert.equal(await status.textContent(),'Uploaded',mode + ' · ' + await status.textContent());
        await page.locator('img').last().evaluate(img => img.decode());
        console.log(mode + ' passed');
      }
      await page.locator('select').selectOption('local');
      await input.setInputFiles(samples[0]);
      await page.getByText('Upload',{exact:true}).click();
      await page.locator('article[data-id]:first-child span').filter({hasText:'synced'}).waitFor();
      assert.equal((await readdir(receipts)).length,1);
      await page.getByText('Remove').click();
      await page.getByText('Remove').waitFor({state:'detached'});
      console.log('Manual upload and recovery passed');
    },env);
    await run('vanilla', async page => {
      await page.locator('input').setInputFiles(samples[1]);
      await page.locator('article span').filter({hasText:'synced'}).waitFor();
      assert.equal((await readdir(receipts)).length,2);
      await page.getByText('Remove').click();
      await page.getByText('Remove').waitFor({state:'detached'});
      console.log('Automatic sync passed');
    },{...env, IUK_AUTO_SYNC:'1'});
  } finally {
    server.kill();
    await done;
  }
}
