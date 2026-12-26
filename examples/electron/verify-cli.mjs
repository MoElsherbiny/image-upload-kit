import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const cwd = await mkdtemp(resolve('.consumer-'));
const run = (entry, ...argv) => execFileSync(process.execPath, [resolve('node_modules',entry), ...argv],
  {cwd, windowsHide:true, encoding:'utf8'});
const cli = (...argv) => run('img-upload-kit/dist/bin.js', ...argv);
try {
  const manifest = JSON.parse(await readFile('package.json','utf8'));
  await writeFile(join(cwd,'package.json'), JSON.stringify({
    name:'consumer', private:true, dependencies:manifest.dependencies,
    devDependencies:{electron:manifest.devDependencies.electron, 'electron-builder':'26'},
  }));
  await writeFile(join(cwd,'tsconfig.json'), JSON.stringify({extends:'../tsconfig.json',include:['iuk-electron/*.ts']}));
  const args = ['--electron','both','--framework','client','--packager','builder','--scaffold','--no-install','--yes'];
  cli('init',...args);
  cli('setup',...args);
  cli('agents');
  assert.equal(JSON.parse(cli('config')).electron.mode,'both');
  assert.equal(JSON.parse(cli('doctor','--json')).ok,true);
  cli('validate');
  run('typescript/bin/tsc','--noEmit','--project','tsconfig.json');
  console.log('Generated Electron host typechecked');
} finally {
  await rm(cwd,{recursive:true,force:true,maxRetries:5});
}
