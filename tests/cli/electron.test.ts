import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runInteractiveInit } from '../../src/cli/init';
import { runDoctor } from '../../src/cli/validation/doctorEngine';
import { validateProjectIntegration } from '../../src/cli/validation/projectValidator';
import { buildRedactedConfigSnapshot } from '../../src/cli/commands/configCommand';
import { runCli } from '../../src/cli';

let cwd: string;
const output = new Writable({ write(_data,_encoding,done) { done(); } });
beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), 'iuk-setup-')); });
afterEach(async () => { await rm(cwd,{recursive:true,force:true}); });

for (const packager of ['builder','forge'] as const) {
  for (const electron of ['local','remote','both'] as const) {
    for (const framework of ['client','react','vue','angular'] as const) {
      it('sets up ' + [packager,electron,framework].join(' / ') + ' without overwrites', async () => {
        const tools = packager === 'builder' ? 'electron-builder' : '@electron-forge/cli';
        const renderer = framework === 'angular' ? '@angular/core' : framework === 'client' ? 'vite' : framework;
        const manifest = { devDependencies:{ electron:'45', [tools]:'*', [renderer]:'*' } };
        await writeFile(join(cwd,'package.json'),JSON.stringify(manifest));
        const execInstall = vi.fn(async () => undefined);
        const opts = { cwd, electron, output, execInstall, yes:true, scaffold:true };
        const preview = await runInteractiveInit({...opts,dryRun:true});
        expect(preview.framework).toBe(framework);
        expect(preview.packages.includes('sharp')).toBe(electron !== 'remote');
        expect(await readdir(cwd)).toEqual(['package.json']);
        expect(execInstall).not.toHaveBeenCalled();
        const setup = await runInteractiveInit(opts);
        expect(setup.installed).toBe(true);
        expect(setup.scaffoldedFiles).toContain('iuk-electron/renderer.ts');
        expect(setup.scaffoldedFiles?.includes('iuk-electron/worker.ts')).toBe(electron !== 'remote');
        const snapshot = await buildRedactedConfigSnapshot(cwd);
        expect(snapshot.electron).toMatchObject({packager, mode:electron, renderer:framework});
        expect(snapshot.resolved.supportsSharp).toBe(electron !== 'remote');
        expect(snapshot.resolved.requiresSeparateProcessingBackend).toBe(electron !== 'local');
        const repeat = await runInteractiveInit({...opts,install:false});
        expect(repeat.scaffoldedFiles).toEqual([]);
        const target = join(cwd,'iuk-electron/renderer.ts');
        await writeFile(target,"import 'sharp';");
        await expect(runInteractiveInit(opts)).rejects.toThrow('conflicts');
        expect(await readFile(target,'utf8')).toBe("import 'sharp';");
        expect(execInstall).toHaveBeenCalledTimes(1);
        expect((await runDoctor({cwd})).ok).toBe(false);
        expect((await validateProjectIntegration(cwd)).valid).toBe(false);
      });
    }
  }
}

it('rejects mistyped modes before installation', async () => {
  await writeFile(join(cwd,'package.json'), '{}');
  await expect(runCli(['init','--cwd',cwd,'--electron','other','--yes'])).rejects.toThrow();
  await expect(runCli(['setup','--cwd',cwd,'--electon','local','--yes'])).rejects.toThrow();
  expect(await readdir(cwd)).toEqual(['package.json']);
});
