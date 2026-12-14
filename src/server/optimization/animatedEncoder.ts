import { UploadValidationError } from '../handler/responses';
import type { loadSharp } from './loadSharp';
import type { OptimizedImageResult } from './types';

type SharpFactory = Awaited<ReturnType<typeof loadSharp>>;

export interface AnimatedEncodeInput {
  /** Original GIF / animated WebP bytes. */
  buffer: Buffer;
  /** Per-frame width after the resize plan. */
  width: number;
  /** Per-frame height after the resize plan. */
  height: number;
  /** Per-frame source dimensions and frame count (used for the pixel guard). */
  sourceWidth: number;
  sourceHeight: number;
  pages: number;
  originalFormat: string;
  quality: number;
  effort?: number;
  limitInputPixels: number;
}

const MIN_QUALITY = 40;

/**
 * Re-encodes a multi-frame GIF / WebP as an animated WebP, keeping every
 * frame and its timing. Frames are only scaled down (never cropped).
 * Size-guarded: retries once at a lower quality and, for WebP sources that
 * still grow, returns the original bytes unchanged.
 */
export async function encodeAnimatedImage(
  sharp: SharpFactory,
  input: AnimatedEncodeInput,
): Promise<OptimizedImageResult> {
  const { buffer, sourceWidth, sourceHeight, pages, limitInputPixels } = input;
  // Sharp decodes every frame, so bound total decoded pixels, not just one frame.
  if (sourceWidth * sourceHeight * pages > limitInputPixels) {
    throw new UploadValidationError(
      'Animated image exceeds the total decoded pixel limit',
    );
  }

  const encode = async (quality: number) =>
    sharp(buffer, {
      failOn: 'error',
      limitInputPixels,
      animated: true,
    })
      .rotate()
      .resize(input.width, input.height, {
        fit: 'inside',
        withoutEnlargement: true,
        kernel: 'lanczos3',
      })
      .webp({ quality, effort: input.effort ?? 4 })
      .toBuffer({ resolveWithObject: true });

  let quality = input.quality;
  let out = await encode(quality);
  if (out.info.size > buffer.length) {
    quality = Math.max(
      MIN_QUALITY,
      Math.round(quality * Math.sqrt(buffer.length / out.info.size)),
    );
    const retry = await encode(quality);
    if (retry.info.size < out.info.size) out = retry;
  }

  // Never bypass maxDimensions: only return the original bytes when no resize was needed
  const wasResized = sourceWidth > input.width || sourceHeight > input.height;
  if (!wasResized && out.info.size > buffer.length && input.originalFormat === 'webp') {
    return {
      buffer,
      width: sourceWidth,
      height: sourceHeight,
      format: 'webp',
      size: buffer.length,
      quality: input.quality,
    };
  }

  return {
    buffer: out.data,
    width: out.info.width || input.width,
    // With animated input Sharp reports the stacked height; use per-frame height.
    height: out.info.pageHeight ?? input.height,
    format: 'webp',
    size: out.info.size,
    quality,
  };
}
