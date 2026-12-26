import { createLocalFsStorageAdapter } from '../storage/localFsAdapter';
import { createImageUploader } from '../server/uploader/createImageUploader';
import type { ImageUploadOptions, UploadedImageData } from '../types/upload';
import type { ImageRequest } from './index';

export type ProcessingSettings = Pick<ImageUploadOptions,
  'aspectRatio' | 'crop' | 'focalPoint' | 'variantWidths' | 'includeBlurHash' |
  'maxDimensions' | 'maxFrames' | 'limitInputPixels' | 'maxWidth' | 'maxHeight' | 'quality' | 'outputFormat'>;
export interface WorkerJob {
  directory: string;
  request: ImageRequest;
  settings: ProcessingSettings;
}

/** Call only from the host's packaged utility process entry point. */
export async function processDesktopImage(job: WorkerJob): Promise<UploadedImageData> {
  const { request, settings } = job;
  const storage = createLocalFsStorageAdapter({ rootDir: job.directory });
  const uploader = createImageUploader({ storage, concurrency: 1 });
  return uploader.uploadImage({ buffer: Buffer.from(request.bytes), type: request.type }, {
    maxFrames: 100,
    ...settings,
    preset: request.preset,
    maxSizeMB: request.bytes.byteLength / (1024 * 1024),
    altText: request.altText,
    quality: request.quality ?? settings.quality ?? 85,
    outputFormat: request.outputFormat ?? settings.outputFormat,
    allowSvg: false,
  });
}

export interface ChildPort {
  postMessage(message: WorkerJob): void;
  once(event: 'message', fn: (result: { image?: UploadedImageData }) => void): unknown;
  once(event: 'exit', fn: () => void): unknown;
  kill(): unknown;
}

export function utilityProcessor(spawn: () => ChildPort, timeoutMs = 90000) {
  return (job: WorkerJob, signal: AbortSignal) => new Promise<UploadedImageData>((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn();
    const stop = () => finish();
    const timer = setTimeout(stop, timeoutMs);
    let done = false;
    function finish(image?: UploadedImageData) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      child.kill();
      if (image) resolve(image);
      else reject(new Error(signal.aborted ? 'UPLOAD_CANCELLED' : 'PROCESSING_FAILED'));
    }
    signal.addEventListener('abort', stop, { once: true });
    child.once('message', result => finish(result?.image));
    child.once('exit', stop);
    try { child.postMessage(job); } catch { stop(); }
  });
}
