import { build } from 'esbuild';
import { build as vite } from 'vite';

await build({
  entryPoints: ['main.ts', 'preload.ts', 'worker.ts'],
  platform: 'node', format: 'cjs', target: 'node22',
  outdir: 'build', outExtension: { '.js': '.cjs' },
  external: ['electron', 'sharp'], bundle: true,
});
await vite({
  configFile: false,
  build: { outDir: 'build/ui', emptyOutDir: true },
});
