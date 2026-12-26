import type { RunInitOptions, RunInitResult } from '../init';
import { normalizeFrameworkOption, type PackageManagerName } from '../detect';
import { promptSelect } from '../tui';
import { formatInstallCommand } from '../package-managers/pmDetector';
import { applyFileWrites, planFileWrites } from '../filesystem/fileManager';
import type { ProjectDetectionReport } from '../types/detection';
import { safeTarget, type DesktopMode, type Packager } from './profile';
import { desktopFiles } from './templates';

export async function setupDesktop(
  opts: RunInitOptions, project: ProjectDetectionReport, pm: PackageManagerName,
  install: NonNullable<RunInitOptions['execInstall']>,
): Promise<RunInitResult> {
  const { cwd, electron: host, installedPackages } = project;
  if (!project.hasPackageJson) throw new Error('Select an existing Electron app with --cwd.');
  if (host?.invalid) throw new Error('Invalid iuk-electron.json');
  const output = opts.output ?? process.stdout;
  const input = opts.input ?? process.stdin;
  const ask = { output, input, nonInteractive: Boolean(opts.yes) };
  const unattended = opts.yes || !input.isTTY || !output.isTTY;
  const detected = project.frontend.detected;
  const framework = normalizeFrameworkOption(opts.framework) ?? host?.renderer ??
    (detected === 'react' || detected === 'vue' || detected === 'angular' ? detected : 'client');
  if (framework !== 'client' && framework !== 'vue' && framework !== 'angular' && framework !== 'react')
    throw new Error('Electron requires react, vue, angular or client.');
  if (opts.storage) throw new Error('Configure server storage separately from Electron.');
  if (opts.electron !== undefined && !['local','remote','both'].includes(opts.electron))
    throw new Error('Expected --electron local|remote|both');
  if (opts.packager !== undefined && !['forge','builder'].includes(opts.packager))
    throw new Error('Expected --packager forge|builder');
  if (unattended && host?.ambiguous && !opts.packager) throw new Error('Choose --packager forge or builder.');
  output.write('Electron · ' + framework + ' · ' + pm + '\n');
  const mode = opts.electron ?? await promptSelect<DesktopMode>({
    ...ask, message: 'Where should images be processed?', initialValue: host?.mode ?? 'remote',
    options: [{value:'remote', label:'HTTPS backend'}, {value:'local', label:'On this device'}, {value:'both', label:'Both'}],
  });
  const cancelled = { cancelled:true, framework, pm, packages:[], installCommand:'', installed:false, storage:'local' } as const;
  if (!mode) return { ...cancelled, packages: [] };
  const packager = opts.packager ?? await promptSelect<Packager>({
    ...ask, message: 'Electron packager', initialValue: host?.packager ?? 'builder',
    options: [{value:'builder', label:'electron-builder'}, {value:'forge', label:'Electron Forge'}],
  });
  if (!packager) return { ...cancelled, packages: [] };
  const scaffold = opts.scaffold || (!unattended && await promptSelect({
    ...ask, message:'Generate starter files?', options:[{value:'yes',label:'Generate'}, {value:'no',label:'Skip'}],
  }) === 'yes');
  const files = scaffold ? desktopFiles(mode, packager, framework) : [];
  for (const file of files) await safeTarget(cwd, file.relativePath);
  const preview = await planFileWrites(cwd, files);
  const peers = { react:['react','react-dom'], vue:['vue'], angular:['@angular/core'], client:[] };
  const prod = ['img-upload-kit', ...peers[framework]].filter(p => !installedPackages.includes(p));
  if (mode !== 'remote' && !host?.productionSharp) prod.push('sharp');
  const dev = ['electron', packager === 'builder' ? 'electron-builder' : '@electron-forge/cli']
    .filter(p => !installedPackages.includes(p));
  const commands = [prod,dev].map((group,i) => group.length ?
    formatInstallCommand(pm,group) + (i ? ' -D' : pm === 'npm' && group.includes('sharp') ? ' --save-prod' : '') : '').filter(Boolean).join(' && ');
  output.write([mode,packager,commands || 'Dependencies ready',...preview.toCreate].join('\n') + '\n');
  for (const conflict of preview.conflicts) output.write('Preserved existing file: ' + conflict.relativePath + '\n');
  if (preview.conflicts.length && !opts.dryRun) throw new Error('Resolve scaffold conflicts before installation.');
  const perform = opts.install ?? (unattended || await promptSelect({
    ...ask, message:'Install dependencies?', options:[{value:'yes',label:'Install'},{value:'no',label:'Skip'}],
  }) === 'yes');
  const installed = Boolean(perform && !opts.dryRun && (prod.length || dev.length));
  if (installed) {
    if (prod.length) await install(pm,prod,cwd);
    if (dev.length) await install(pm,dev,cwd,true);
  }
  if (installed) output.write('Dependencies installed.\n');
  for (const file of files) await safeTarget(cwd, file.relativePath);
  const result = await applyFileWrites(cwd,files,{ dryRun:opts.dryRun });
  if (result.conflicts.length && !opts.dryRun) throw new Error('Files changed during setup. Review preserved files.');
  if (files.length) output.write('Connect the generated entries as shown in iuk-electron/README.md. Run img-upload-kit doctor.\n');
  return {cancelled:false,framework,storage:'local',pm,packages:[...prod,...dev],installCommand:commands,
    installed,dryRun:opts.dryRun,scaffoldedFiles:result.written};
}
