export interface DanglingSourceMap {
  file: string;
  reference: string;
}

/** Reads the packed file list (POSIX paths) from `npm pack --dry-run --json`. */
export function listPackedFiles(rootDir?: string): string[];

/** Returns every packed file whose `sourceMappingURL` points outside the tarball. */
export function findDanglingSourceMaps(rootDir: string, packedFiles: string[]): DanglingSourceMap[];
