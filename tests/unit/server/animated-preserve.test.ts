import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { createImageUploader, optimizeImage } from '../../../src/server';
import { createMemoryStorageAdapter } from '../../../src/storage';
import { isUploadKitError } from '../../../src/types/errors';

const COLORS = ['#ff0000', '#00ff00', '#0000ff'];

async function makeFrames(count: number, width = 200, height = 100) {
  return Promise.all(
    Array.from({ length: count }, (_, i) =>
      sharp({
        create: {
          width,
          height,
          channels: 3,
          background: COLORS[i % COLORS.length],
        },
      })
        .png()
        .toBuffer(),
    ),
  );
}

async function makeAnimatedGif(count = 3, width = 200, height = 100) {
  return sharp(await makeFrames(count, width, height), {
    join: { animated: true },
  })
    .gif({ delay: Array(count).fill(100) })
    .toBuffer();
}

async function pagesOf(buf: Buffer) {
  return (await sharp(buf, { animated: true }).metadata()).pages ?? 1;
}

describe('animated GIF / WebP preservation', () => {
  it('flattens an animated GIF to one frame by default', async () => {
    const gif = await makeAnimatedGif();
    const out = await optimizeImage(gif, { outputFormat: 'webp' });
    expect(await pagesOf(out.buffer)).toBe(1);
  });

  it('keeps every frame when animated is enabled', async () => {
    const gif = await makeAnimatedGif(3);
    const out = await optimizeImage(gif, { animated: true });
    expect(out.format).toBe('webp');
    expect(await pagesOf(out.buffer)).toBe(3);
    expect(out.width).toBe(200);
    expect(out.height).toBe(100);
  });

  it("accepts animated: 'preserve' and scales frames down to maxDimensions", async () => {
    const gif = await makeAnimatedGif(3, 400, 200);
    const out = await optimizeImage(gif, {
      animated: 'preserve',
      maxDimensions: { width: 100, height: 100 },
    });
    expect(await pagesOf(out.buffer)).toBe(3);
    expect(out.width).toBe(100);
    expect(out.height).toBe(50);
  });

  it('keeps the animation of an animated WebP source', async () => {
    const webp = await sharp(await makeFrames(4), { join: { animated: true } })
      .webp({ delay: [80, 80, 80, 80] })
      .toBuffer();
    const out = await optimizeImage(webp, { animated: true });
    expect(await pagesOf(out.buffer)).toBe(4);
  });

  it('still enforces maxDimensions when a WebP source would grow', async () => {
    const webp = await sharp(await makeFrames(3, 400, 200), {
      join: { animated: true },
    })
      .webp({ quality: 1, effort: 6, delay: [80, 80, 80] })
      .toBuffer();
    const out = await optimizeImage(webp, {
      animated: true,
      quality: 100,
      maxDimensions: { width: 100, height: 100 },
    });
    expect(out.width).toBeLessThanOrEqual(100);
    expect(out.height).toBeLessThanOrEqual(100);
    expect(await pagesOf(out.buffer)).toBe(3);
  });

  it('leaves static images on the normal pipeline', async () => {
    const [png] = await makeFrames(1);
    const out = await optimizeImage(png, { animated: true, outputFormat: 'webp' });
    expect(out.format).toBe('webp');
    expect(await pagesOf(out.buffer)).toBe(1);
  });

  it('respects maxFrames', async () => {
    const gif = await makeAnimatedGif(5);
    await expect(
      optimizeImage(gif, { animated: true, maxFrames: 3 }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isUploadKitError(err) && err.code === 'RESOURCE_LIMIT_EXCEEDED',
    );
  });

  it('rejects animations whose total decoded pixels exceed the limit', async () => {
    const gif = await makeAnimatedGif(5, 200, 100); // 5 * 20_000 = 100_000 px
    await expect(
      optimizeImage(gif, { animated: true, limitInputPixels: 50_000 }),
    ).rejects.toThrow(/pixel limit/i);
  });

  it('uploads an animated GIF end to end with a static blur placeholder', async () => {
    const storage = createMemoryStorageAdapter();
    const uploader = createImageUploader({ storage, defaultBucket: 'assets' });
    // GIF is not in the default allowed formats, so opt in per upload
    const allowedFormats = ['image/gif', 'image/webp'];
    const gif = await makeAnimatedGif(3);
    const input = { buffer: gif, name: 'loop.gif', type: 'image/gif' };

    const flat = await uploader.uploadImage(input, { allowedFormats });
    const animated = await uploader.uploadImage(input, {
      animated: true,
      allowedFormats,
    });

    const stored = await storage.download?.(
      'assets',
      animated.storagePath ?? '',
    );
    expect(flat.format).not.toBe('gif');
    expect(animated.format).toBe('webp');
    expect(animated.blurDataUrl.startsWith('data:image/')).toBe(true);
    expect(stored).toBeDefined();
    expect(await pagesOf(Buffer.from(stored as Uint8Array))).toBe(3);
  });
});
