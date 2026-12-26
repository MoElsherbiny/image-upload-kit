import type { UploadedImageData } from '../types/upload';
import type { DesktopBridge, DesktopImage, ImageRequest } from './index';
import { isImageId } from './index';

export interface DesktopUploadOptions {
  signal?: AbortSignal;
  preset?: string;
  quality?: number;
  outputFormat?: ImageRequest['outputFormat'];
  altText?: string;
  onUploadProgress?: (percent: number) => void;
}

export function createElectronUploader(bridge: DesktopBridge, maxBytes = 10 * 1024 * 1024) {
  async function uploader(file: File, options: DesktopUploadOptions = {}): Promise<DesktopImage> {
    if (!file.size || file.size > maxBytes) throw new Error('INVALID_IMAGE_SIZE');
    const { signal, onUploadProgress, quality, outputFormat, altText, preset } = options;
    signal?.throwIfAborted();
    const bytes = new Uint8Array(await file.arrayBuffer());
    const requestId = crypto.randomUUID();
    const cancel = () => { void bridge.cancel(requestId).catch(() => undefined); };
    onUploadProgress?.(10);
    signal?.throwIfAborted();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const result = await bridge.save({ requestId, bytes, type: file.type, quality, outputFormat, altText, preset });
      if (signal?.aborted) {
        await bridge.remove(result.id);
        signal.throwIfAborted();
      }
      onUploadProgress?.(100);
      return result;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  async function customDeleter(data: UploadedImageData | string) {
    const url = new URL(typeof data === 'string' ? data : data.url);
    const id = url.pathname.slice(1);
    if (url.protocol !== 'iuk-media:' || url.host !== 'images' || url.username || url.password || url.search || url.hash || !isImageId(id))
      throw new Error('INVALID_IMAGE_ID');
    await bridge.remove(id);
  }
  return { uploader, customDeleter };
}
