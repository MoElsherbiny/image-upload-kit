import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { findDanglingSourceMaps, listPackedFiles } from '../../scripts/check-sourcemaps.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const hasDist = existsSync(path.join(rootDir, 'dist', 'index.js'));

describe('findDanglingSourceMaps', () => {
  const fixture = mkdtempSync(path.join(tmpdir(), 'iuk-sourcemaps-'));
  const write = (file: string, code: string) => {
    mkdirSync(path.dirname(path.join(fixture, file)), { recursive: true });
    writeFileSync(path.join(fixture, file), code);
  };
  afterAll(() => rmSync(fixture, { recursive: true, force: true }));

  write('dist/a.js', 'export {};\n//# sourceMappingURL=a.js.map\n');
  write('dist/a.js.map', '{}');
  write('dist/b.cjs', 'module.exports = {};\n//# sourceMappingURL=b.cjs.map\n');
  write('dist/b.cjs.map', '{}');
  write('dist/c.js', 'export {};\n//# sourceMappingURL=data:application/json;base64,e30=\n');
  write('dist/d.css', '.x{}\n/*# sourceMappingURL=d.css.map */\n');
  write('dist/e.js', 'export {};\n');

  it('accepts references that resolve inside the tarball and inline data: maps', () => {
    const packed = ['dist/a.js', 'dist/a.js.map', 'dist/c.js', 'dist/e.js'];
    expect(findDanglingSourceMaps(fixture, packed)).toEqual([]);
  });

  it('flags JS and CSS references whose map is left out of the tarball', () => {
    const packed = ['dist/b.cjs', 'dist/d.css', 'dist/e.js', 'dist/b.cjs.map.unused'];
    expect(findDanglingSourceMaps(fixture, packed)).toEqual([
      { file: 'dist/b.cjs', reference: 'b.cjs.map' },
      { file: 'dist/d.css', reference: 'd.css.map' },
    ]);
  });
});

describe.skipIf(!hasDist)('published tarball (run `npm run build` first)', () => {
  it(
    'has no sourceMappingURL pointing to a file missing from the tarball',
    () => {
      const packed = listPackedFiles(rootDir);
      expect(packed.length).toBeGreaterThan(20);
      expect(findDanglingSourceMaps(rootDir, packed)).toEqual([]);
    },
    45_000,
  );
});
