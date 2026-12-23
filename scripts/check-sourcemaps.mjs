/**
 * Publish guard: every `sourceMappingURL` comment in the npm tarball must
 * resolve to a file that is also in the tarball (or be an inline data: URI).
 *
 *   node scripts/check-sourcemaps.mjs   # exits 1 on any dangling reference
 *
 * It reads the real file list from `npm pack --dry-run --json`, so it honours
 * `files`, negations and `.npmignore` exactly as `npm publish` will. The pure
 * `findDanglingSourceMaps()` helper is also used by
 * `tests/packaging/sourcemaps.test.ts`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCANNED_EXT_RE = /\.(?:[cm]?js|css|d\.[cm]?ts)$/;
// Matches both `//# sourceMappingURL=x` and `/*# sourceMappingURL=x */`.
const SOURCE_MAP_RE = /[/*][#@]\s*sourceMappingURL=([^\s'"*]+)/g;

/** Reads the packed file list from `npm pack --dry-run --json`. */
export function listPackedFiles(rootDir = process.cwd()) {
  const isWindows = process.platform === 'win32';
  const raw = execFileSync(isWindows ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: rootDir,
    encoding: 'utf8',
    shell: isWindows,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // npm <= 11 prints an array of entries; npm >= 12 an object keyed by name.
  const start = raw.search(/^[[{]/m);
  if (start < 0) throw new Error('npm pack --dry-run --json printed no JSON');
  const closer = raw[start] === '[' ? ']' : '}';
  const parsed = JSON.parse(raw.slice(start, raw.lastIndexOf(closer) + 1));
  const entries = Array.isArray(parsed) ? parsed : Object.values(parsed);
  if (entries.length !== 1) throw new Error(`expected 1 pack entry, got ${entries.length}`);
  return entries[0].files.map((file) => file.path.replace(/\\/g, '/'));
}

/**
 * @param {string} rootDir package root on disk
 * @param {string[]} packedFiles tarball-relative POSIX paths
 * @returns {{ file: string, reference: string }[]} dangling references
 */
export function findDanglingSourceMaps(rootDir, packedFiles) {
  const packed = new Set(packedFiles);
  const dangling = [];
  for (const file of packedFiles) {
    if (!SCANNED_EXT_RE.test(file)) continue;
    const fullPath = path.join(rootDir, file);
    if (!existsSync(fullPath)) continue;
    const code = readFileSync(fullPath, 'utf8');
    for (const match of code.matchAll(SOURCE_MAP_RE)) {
      const reference = match[1];
      if (reference.startsWith('data:')) continue;
      if (/^[a-z][a-z\d+.-]*:/i.test(reference)) {
        dangling.push({ file, reference }); // absolute URLs never resolve offline
        continue;
      }
      const target = path.posix.normalize(
        path.posix.join(path.posix.dirname(file), decodeURIComponent(reference.split(/[?#]/)[0])),
      );
      if (!packed.has(target)) dangling.push({ file, reference });
    }
  }
  return dangling;
}

const isMain =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const packedFiles = listPackedFiles(rootDir);
  const dangling = findDanglingSourceMaps(rootDir, packedFiles);
  for (const { file, reference } of dangling) {
    console.error(`  FAIL ${file} points to ${reference}, which is not in the tarball`);
  }
  console.log(
    `\ncheck-sourcemaps: scanned ${packedFiles.length} packed files, ${dangling.length} dangling source map reference(s)`,
  );
  process.exit(dangling.length > 0 ? 1 : 0);
}
