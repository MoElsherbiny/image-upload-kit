import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defineConfig, type Options } from 'tsup';

const CSS_LAYERS = [
  'src/react/styles/tokens.css',
  'src/react/styles/primitives.css',
  'src/react/styles/quality-and-inputs.css',
  'src/react/styles/dropzone-and-tiles.css',
  'src/react/styles/modals-and-dock.css',
  'src/react/styles/animated-image.css',
];

/** Entry outputs that are React Web client modules and must start with 'use client'. */
const CLIENT_ENTRIES = new Set(['react', 'headless']);
const USE_CLIENT = "'use client';";
const REACT_IMPORT_RE =
  /(?:from\s*|import\s*\(\s*|require\(\s*)["']react(?:\/jsx-runtime|-dom)?["']/;

const PEER_EXTERNALS: (string | RegExp)[] = [
  'react',
  'react-dom',
  'react/jsx-runtime',
  'react-native',
  'vue',
  /^@angular\//,
  'sharp',
  'electron',
];

async function bundleModularStyles(): Promise<void> {
  await mkdir('dist/styles', { recursive: true });
  const chunks = await Promise.all(
    CSS_LAYERS.map((file) => readFile(file, 'utf8')),
  );
  const banner = '/* image-upload-kit - bundled modular styles */\n';
  const cssDts = 'export {};\n';
  await writeFile('dist/styles.css', banner + chunks.join('\n\n'), 'utf8');
  await writeFile('dist/styles.css.d.cts', cssDts, 'utf8');
  await Promise.all(
    CSS_LAYERS.flatMap((file) => {
      const base = path.basename(file);
      return [
        copyFile(file, path.join('dist/styles', base)),
        writeFile(path.join('dist/styles', `${base}.d.cts`), cssDts, 'utf8'),
      ];
    }),
  );
}

function isClientFile(entryName: string, code: string): boolean {
  if (CLIENT_ENTRIES.has(entryName)) return true;
  return entryName.startsWith('chunk-') && REACT_IMPORT_RE.test(code);
}

/**
 * esbuild drops module-level directives while bundling, so 'use client' is
 * (re)applied here as the very first statement of every client entry and of
 * every shared chunk that imports React. Server-reachable files never import
 * React, so they never receive the directive.
 */
async function applyUseClientDirectives(): Promise<void> {
  const files = await readdir('dist');
  await Promise.all(
    files
      .filter((file) => /\.c?js$/.test(file))
      .map(async (file) => {
        const entryName = file.replace(/\.c?js$/, '');
        const fullPath = path.join('dist', file);
        const code = await readFile(fullPath, 'utf8');
        if (!isClientFile(entryName, code)) return;
        if (/^["']use client["']/.test(code)) return;
        await writeFile(fullPath, `${USE_CLIENT}\n${code}`);
        await shiftSourceMapOneLine(`${fullPath}.map`);
      }),
  );
}

/** Keeps a sibling source map accurate after one line was prepended. */
async function shiftSourceMapOneLine(mapPath: string): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(mapPath, 'utf8');
  } catch {
    return;
  }
  const map = JSON.parse(raw) as { mappings?: string };
  map.mappings = `;${map.mappings ?? ''}`;
  await writeFile(mapPath, JSON.stringify(map));
}

export default defineConfig(async (options): Promise<Options[]> => {
  if (!options.watch) {
    await rm('dist', { recursive: true, force: true });
  }

  const pkg = JSON.parse(await readFile('package.json', 'utf8')) as {
    version?: string;
  };
  const pkgVersion = pkg.version || '2.3.0';

  // Source maps are only emitted for local `tsup --watch` builds. The published
  // output is unminified and readable on its own, and shipping maps (with their
  // embedded sources) would roughly double the install size. A build without
  // maps also carries no `sourceMappingURL` comments, so consumers' bundlers
  // and devtools never warn about missing .map files. `npm run check:sourcemaps`
  // guards the tarball against dangling references.
  const sourcemap = Boolean(options.watch);

  return [
    {
      // One build graph for every library entry so that stateful modules
      // (ImageUploadContext, the blurService singleton, i18n) live in exactly
      // one shared chunk per format instead of being duplicated per entry.
      entry: {
        index: 'src/index.ts',
        client: 'src/client/index.ts',
        'electron': 'src/electron/index.ts',
        'electron-main': 'src/electron/main.ts',
        'electron-preload': 'src/electron/preload.ts',
        'electron-renderer': 'src/electron/renderer.ts',
        server: 'src/server/index.ts',
        'server-handler': 'src/server/handler/index.ts',
        storage: 'src/storage/index.ts',
        blur: 'src/blur/index.ts',
        react: 'src/react/index.ts',
        headless: 'src/react/headless/index.ts',
        vue: 'src/vue/index.ts',
        angular: 'src/angular/index.ts',
        'react-native': 'src/react-native/index.ts',
      },
      format: ['esm', 'cjs'],
      dts: true,
      clean: false,
      sourcemap,
      splitting: true,
      treeshake: false,
      external: PEER_EXTERNALS,
      define: {
        __PKG_VERSION__: JSON.stringify(pkgVersion),
      },
      async onSuccess() {
        await applyUseClientDirectives();
        await bundleModularStyles();
      },
    },
    {
      entry: {
        cli: 'src/cli/index.ts',
      },
      format: ['esm', 'cjs'],
      dts: true,
      clean: false,
      sourcemap,
      splitting: false,
      external: PEER_EXTERNALS,
      define: {
        __PKG_VERSION__: JSON.stringify(pkgVersion),
      },
      async onSuccess() {
        const binCode = [
          '#!/usr/bin/env node',
          "import { runCli } from './cli.js';",
          '',
          'void runCli().catch((err) => {',
          '  console.error(err instanceof Error ? err.message : String(err));',
          '  process.exitCode = 1;',
          '});',
          '',
        ].join('\n');
        await writeFile('dist/bin.js', binCode, 'utf8');
      },
    },
  ];
});
