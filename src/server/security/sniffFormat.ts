import { UploadValidationError } from '../handler/responses';

export type SniffedImageFormat =
  | 'jpeg'
  | 'png'
  | 'gif'
  | 'webp'
  | 'avif'
  | 'heif'
  | 'tiff'
  | 'bmp'
  | 'ico'
  | 'svg';

export interface SniffedFormatResult {
  format: SniffedImageFormat;
  mime: string;
}

const AVIF_BRANDS = new Set(['avif', 'avis']);
const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1']);
const WEBP_CHUNKS = new Set(['VP8 ', 'VP8L', 'VP8X']);

function readAscii(bytes: Uint8Array, start: number, end: number): string {
  let out = '';
  const limit = Math.min(bytes.length, end);
  for (let i = start; i < limit; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function hasTextPolyglotPrefix(bytes: Uint8Array, offset: number): boolean {
  const sample = readAscii(bytes, offset, Math.min(bytes.length, offset + 64))
    .trimStart()
    .toLowerCase();
  return (
    sample.startsWith('<script') ||
    sample.startsWith('<!doctype html') ||
    sample.startsWith('<html') ||
    sample.startsWith('<?php')
  );
}

function sniffIsoBmff(bytes: Uint8Array): SniffedFormatResult | null {
  if (bytes.length < 12) return null;
  if (readAscii(bytes, 4, 8) !== 'ftyp') return null;

  const boxSize =
    ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  if (boxSize < 12 || boxSize > bytes.length + 1024 * 1024 * 64) {
    return null;
  }
  const maxOffset = Math.min(
    bytes.length,
    boxSize >= 16 ? Math.min(boxSize, 128) : 64,
  );

  const majorBrand = readAscii(bytes, 8, 12).toLowerCase();
  if (AVIF_BRANDS.has(majorBrand)) {
    return { format: 'avif', mime: 'image/avif' };
  }

  const brands = [majorBrand];
  for (let offset = 16; offset + 4 <= maxOffset; offset += 4) {
    brands.push(readAscii(bytes, offset, offset + 4).toLowerCase());
  }

  if (brands.some((b) => AVIF_BRANDS.has(b))) {
    return { format: 'avif', mime: 'image/avif' };
  }
  if (brands.some((b) => HEIF_BRANDS.has(b))) {
    return { format: 'heif', mime: 'image/heif' };
  }

  return null;
}

function sniffTextSvg(bytes: Uint8Array): SniffedFormatResult | null {
  const sampleLength = Math.min(bytes.length, 4096);
  // Reject binary payloads containing NUL bytes in the text header
  for (let i = 0; i < Math.min(sampleLength, 512); i++) {
    if (bytes[i] === 0x00) return null;
  }

  const text = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes.subarray(0, sampleLength))
    .replace(/^\uFEFF/, '')
    .trimStart();

  if (!text.startsWith('<')) return null;
  if (/^<\?php\b/i.test(text)) return null;

  // Advance past leading XML prolog, comments, and DOCTYPE declarations in linear time
  let pos = 0;
  const len = text.length;
  while (pos < len) {
    while (pos < len && /\s/.test(text[pos])) pos++;
    if (text.startsWith('<!--', pos)) {
      const end = text.indexOf('-->', pos + 4);
      if (end === -1) return null;
      pos = end + 3;
      continue;
    }
    if (text.slice(pos, pos + 5).toLowerCase() === '<?xml') {
      const end = text.indexOf('?>', pos + 5);
      if (end === -1) return null;
      pos = end + 2;
      continue;
    }
    if (text.slice(pos, pos + 9).toLowerCase() === '<!doctype') {
      const bracketStart = text.indexOf('[', pos + 9);
      const gt = text.indexOf('>', pos + 9);
      if (gt === -1) return null;
      if (bracketStart !== -1 && bracketStart < gt) {
        const subsetEnd = text.indexOf(']>', bracketStart + 1);
        if (subsetEnd === -1) return null;
        pos = subsetEnd + 2;
      } else {
        pos = gt + 1;
      }
      continue;
    }
    break;
  }
  const stripped = text.slice(pos);

  if (/^<svg[\s>/]/i.test(stripped) || /<svg[\s>/]/i.test(text)) {
    if (/^<!doctype\s+html\b/i.test(text) || /^<html[\s>]/i.test(stripped)) {
      return null;
    }
    return { format: 'svg', mime: 'image/svg+xml' };
  }

  return null;
}

/**
 * Inspects magic bytes of a buffer to determine its true image format,
 * independent of any client-supplied MIME type or file extension.
 * Rejects truncated headers and obvious HTML/PHP/script polyglot headers.
 */
export function sniffImageFormat(
  input: Buffer | Uint8Array,
): SniffedFormatResult | null {
  const bytes =
    input instanceof Uint8Array
      ? input
      : new Uint8Array(input as ArrayBufferLike);
  if (bytes.length < 4) return null;

  // JPEG: FF D8 FF followed by a valid marker byte
  if (
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff &&
    bytes[3] >= 0xc0
  ) {
    return { format: 'jpeg', mime: 'image/jpeg' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR chunk header (minimum 24 bytes)
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a &&
    readAscii(bytes, 12, 16) === 'IHDR'
  ) {
    return { format: 'png', mime: 'image/png' };
  }

  // GIF: GIF87a or GIF89a + 7-byte Logical Screen Descriptor (minimum 13 bytes)
  if (bytes.length >= 13) {
    const header = readAscii(bytes, 0, 6);
    if (
      (header === 'GIF87a' || header === 'GIF89a') &&
      !hasTextPolyglotPrefix(bytes, 6)
    ) {
      return { format: 'gif', mime: 'image/gif' };
    }
  }

  // WebP: RIFF....WEBP + valid VP8/VP8L/VP8X chunk header (minimum 16 bytes)
  if (
    bytes.length >= 16 &&
    readAscii(bytes, 0, 4) === 'RIFF' &&
    readAscii(bytes, 8, 12) === 'WEBP' &&
    WEBP_CHUNKS.has(readAscii(bytes, 12, 16))
  ) {
    return { format: 'webp', mime: 'image/webp' };
  }

  // ISO BMFF (AVIF / HEIC / HEIF)
  const bmff = sniffIsoBmff(bytes);
  if (bmff) return bmff;

  // TIFF: II*\0 (little-endian) or MM\0* (big-endian) + IFD offset (minimum 8 bytes)
  if (
    bytes.length >= 8 &&
    ((bytes[0] === 0x49 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x2a &&
      bytes[3] === 0x00) ||
      (bytes[0] === 0x4d &&
        bytes[1] === 0x4d &&
        bytes[2] === 0x00 &&
        bytes[3] === 0x2a))
  ) {
    return { format: 'tiff', mime: 'image/tiff' };
  }

  // BMP: BM + 14-byte file header + minimum 12-byte DIB header (26 bytes)
  if (
    bytes.length >= 26 &&
    bytes[0] === 0x42 &&
    bytes[1] === 0x4d &&
    !hasTextPolyglotPrefix(bytes, 2)
  ) {
    return { format: 'bmp', mime: 'image/bmp' };
  }

  // ICO: 00 00 01 00 + image count >= 1 (minimum 6 bytes)
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x00 &&
    bytes[2] === 0x01 &&
    bytes[3] === 0x00 &&
    (bytes[4] !== 0x00 || bytes[5] !== 0x00)
  ) {
    return { format: 'ico', mime: 'image/x-icon' };
  }

  return sniffTextSvg(bytes);
}

export function assertMagicBytesAllowed(
  buffer: Buffer | Uint8Array,
  allowedFormats: string[],
  allowSvg: boolean = false,
): SniffedFormatResult {
  const sniffed = sniffImageFormat(buffer);
  if (!sniffed) {
    throw new UploadValidationError(
      'Unsupported image format: file content is not a recognized image',
      { code: 'UNSUPPORTED_FORMAT' },
    );
  }

  if (sniffed.format === 'svg' && !allowSvg) {
    throw new UploadValidationError(
      'File type image/svg+xml is not allowed unless allowSvg: true is set',
      { code: 'UNSUPPORTED_FORMAT' },
    );
  }

  if (allowedFormats.length > 0 && !allowedFormats.includes(sniffed.mime)) {
    throw new UploadValidationError(
      `File type ${sniffed.mime} is not allowed. Allowed: ${allowedFormats.join(', ')}`,
      { code: 'UNSUPPORTED_FORMAT' },
    );
  }

  return sniffed;
}
