import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';

export type DesktopMode = 'remote' | 'local' | 'both';
export type Packager = 'forge' | 'builder';
export interface ElectronProfile {
  mode?: DesktopMode;
  packager?: Packager;
  ambiguous: boolean;
  renderer: 'react' | 'vue' | 'angular' | 'client';
  productionSharp: boolean;
  invalid?: boolean;
}

export async function safeTarget(root: string, file: string) {
  let here = path.resolve(root);
  for (const part of file.split(/[\\/]/)) {
    if (!part || part === '.' || part === '..' || part.includes(':')) throw new Error('Unsafe scaffold path');
    here = path.join(here, part);
    try {
      if ((await lstat(here)).isSymbolicLink()) throw new Error('Refusing symbolic link: ' + file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return here;
}

export async function detectElectron(
  root: string, packages: Set<string>, files: Set<string>, productionSharp: boolean,
): Promise<ElectronProfile | undefined> {
  const forge = packages.has('@electron-forge/cli') || [...files].some(f => f.startsWith('forge.config.'));
  const builder = packages.has('electron-builder') || [...files].some(f => f.startsWith('electron-builder.'));
  const renderer = packages.has('react') ? 'react' : packages.has('vue') ? 'vue' :
    packages.has('@angular/core') ? 'angular' : 'client';
  const profile: ElectronProfile = {
    ambiguous: forge && builder, renderer, productionSharp,
    packager: forge ? 'forge' : builder ? 'builder' : undefined,
  };
  if (files.has('iuk-electron.json')) {
    try {
      const saved = JSON.parse(await readFile(await safeTarget(root, 'iuk-electron.json'), 'utf8'));
      if (!['local','remote','both'].includes(saved.mode) ||
          !['builder','forge'].includes(saved.packager) ||
          !['react','vue','angular','client'].includes(saved.renderer)) throw new Error();
      return { ...profile, ambiguous: false, mode: saved.mode, packager: saved.packager, renderer: saved.renderer };
    } catch { return { ...profile, invalid: true }; }
  }
  if (forge || builder || packages.has('electron') || packages.has('electron-vite')) return profile;
}

export async function diagnoseElectron(root: string, profile: ElectronProfile) {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (profile.invalid) errors.push('Invalid iuk-electron.json');
  if (!profile.mode) warnings.push('Select an Electron mode with init --electron remote, local or both.');
  if (profile.ambiguous) warnings.push('Select --packager forge or builder.');
  const local = profile.mode && profile.mode !== 'remote';
  if (local && !profile.productionSharp) errors.push('Install sharp as a desktop production dependency.');
  const read = async (f: string) => {
    try { return await readFile(await safeTarget(root, f), 'utf8'); }
    catch { return ''; }
  };
  if (profile.mode) {
    const names = local ? ['renderer','main','preload','worker'] : ['renderer'];
    for (const name of names) {
      const file = 'iuk-electron/' + name + '.ts';
      const source = await read(file);
      if (!source) errors.push('Missing starter entry ' + file);
      if (name === 'renderer' && /['"](?:sharp|electron|node:[^'"]+|img-upload-kit\/(?:server|storage|electron\/main))['"]/.test(source))
        errors.push('Remove privileged imports from ' + file);
      if (name === 'preload' && !source.includes('createImageBridge')) errors.push('Missing preload bridge.');
      if (/nodeIntegration\s*:\s*true|(?:sandbox|webSecurity|contextIsolation)\s*:\s*false/.test(source))
        errors.push('Unsafe Electron settings in ' + file);
    }
    if (local) {
      const recipe = await read('iuk-electron/unpack.json');
      if (!recipe.includes('sharp') || !recipe.includes('@img')) errors.push('Missing Sharp native unpack settings.');
      warnings.push('Verify the active packager config, bundled preload and worker in a packaged build. Dynamic config is not executed.');
    }
  }
  return { errors, warnings };
}
