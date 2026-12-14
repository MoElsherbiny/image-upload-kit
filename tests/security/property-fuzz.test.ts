import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  assertImageMetadataLimits,
  sanitizeSvg,
  sniffImageFormat,
  UploadValidationError,
} from '../../src/server';
import { createMemoryStorageAdapter } from '../../src/storage/memoryAdapter';

const KNOWN_FORMATS = new Set([
  'jpeg',
  'png',
  'gif',
  'webp',
  'avif',
  'heif',
  'tiff',
  'bmp',
  'ico',
  'svg',
]);

describe('Security property-based fuzzing (fast-check)', () => {
  it('sniffImageFormat never throws on arbitrary binary inputs and only returns allowlisted formats', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 512 }), (bytes) => {
        const result = sniffImageFormat(bytes);
        if (result !== null) {
          expect(KNOWN_FORMATS.has(result.format)).toBe(true);
          expect(result.mime).toMatch(/^image\//);
        }
      }),
      { numRuns: 250 },
    );
  });

  it('sniffImageFormat handles adversarial SVG comment/prolog/DOCTYPE prefixes linearly without throwing', () => {
    const prefixPiece = fc.constantFrom(
      ' ',
      '\t',
      '\n',
      '<!--',
      '-->',
      '<?xml version="1.0"?>',
      '<!DOCTYPE svg>',
      '<!DOCTYPE svg [<!ENTITY x "y">]>',
      '<svg xmlns="http://www.w3.org/2000/svg">',
      '<!-- unclosed',
      '<!',
      '<?',
    );

    fc.assert(
      fc.property(fc.array(prefixPiece, { minLength: 0, maxLength: 40 }), (parts) => {
        const payload = Buffer.from(parts.join(''), 'utf8');
        const result = sniffImageFormat(payload);
        if (result !== null) {
          expect(KNOWN_FORMATS.has(result.format)).toBe(true);
        }
      }),
      { numRuns: 200 },
    );
  });

  it('sanitizeSvg never leaks dangerous tags, event handlers, or executable URI schemes', () => {
    const hostileAttr = fc.constantFrom(
      'onload="alert(1)"',
      'onclick="evil()"',
      'onmouseover="x()"',
      'href="javascript:alert(1)"',
      'xlink:href="vbscript:msgbox(1)"',
      'href="data:text/html;base64,PHNjcmlwdD4="',
      'fill="#123456"',
      'width="16"',
    );
    const hostileChild = fc.constantFrom(
      '<script>alert(1)</script>',
      '<foreignObject><iframe src="https://evil.test"></iframe></foreignObject>',
      '<object data="https://evil.test/x.swf"></object>',
      '<embed src="https://evil.test/y.swf"/>',
      '<rect width="10" height="10" fill="#22c55e"/>',
      '<circle cx="5" cy="5" r="4"/>',
    );

    fc.assert(
      fc.property(
        fc.array(hostileAttr, { minLength: 0, maxLength: 5 }),
        fc.array(hostileChild, { minLength: 0, maxLength: 5 }),
        fc.string({ maxLength: 40 }),
        (attrs, children, randomNoise) => {
          const doc = `<svg xmlns="http://www.w3.org/2000/svg" ${attrs.join(' ')}>${children.join('')}${randomNoise}</svg>`;
          try {
            const sanitized = sanitizeSvg(doc).toString('utf8');
            expect(sanitized).not.toMatch(/<\s*(script|foreignObject|iframe|object|embed)\b/i);
            expect(sanitized).not.toMatch(/\bon[a-z]+\s*=/i);
            expect(sanitized).not.toMatch(/(javascript|vbscript):/i);
          } catch (err) {
            expect(err).toBeInstanceOf(UploadValidationError);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it('assertImageMetadataLimits always rejects dimensions or pixel counts above configured bounds', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 50_000 }),
        fc.integer({ min: 1, max: 50_000 }),
        fc.integer({ min: 1, max: 1_000 }),
        (width, height, maxDim) => {
          const maxPixels = maxDim * maxDim;
          const exceeds = width > maxDim || height > maxDim || width * height > maxPixels;
          if (exceeds) {
            expect(() =>
              assertImageMetadataLimits(
                { width, height, pages: 1 },
                { maxWidth: maxDim, maxHeight: maxDim, maxPixels, maxFrames: 10 },
              ),
            ).toThrow();
          } else {
            expect(() =>
              assertImageMetadataLimits(
                { width, height, pages: 1 },
                { maxWidth: maxDim, maxHeight: maxDim, maxPixels, maxFrames: 10 },
              ),
            ).not.toThrow();
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it('memoryStorageAdapter normalizes slash-heavy prefixes linearly and enforces traversal rejection', async () => {
    const safeSegment = fc.stringMatching(/^[a-z0-9_-]{1,12}$/);
    const slashRun = fc.integer({ min: 0, max: 64 }).map((n) => '/'.repeat(n));

    await fc.assert(
      fc.asyncProperty(safeSegment, safeSegment, slashRun, slashRun, async (dir, file, lead, trail) => {
        const adapter = createMemoryStorageAdapter({ baseUrl: `https://memory.local/uploads${trail}` });
        const path = `${dir}/${file}.webp`;
        const uploaded = await adapter.upload({
          bucket: 'media',
          path,
          data: new Uint8Array([1, 2, 3]),
          contentType: 'image/webp',
        });

        expect(uploaded.url).toBe(`https://memory.local/uploads/media/${path}`);
        const listed = await adapter.list('media', `${lead}${dir}${trail}`);
        expect(listed.items.some((item) => item.name === `${file}.webp`)).toBe(true);
        await expect(
          adapter.upload({
            bucket: 'media',
            path: `${dir}/../${file}.webp`,
            data: new Uint8Array([1]),
            contentType: 'image/webp',
          }),
        ).rejects.toThrow();
      }),
      { numRuns: 100 },
    );
  });
});
