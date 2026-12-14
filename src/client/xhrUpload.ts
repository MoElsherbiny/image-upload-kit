import type {
  CropStrategy,
  ExplicitOutputFormat,
  ImageAspectRatio,
  ImageDimensions,
  UploadedImageData,
} from '../types';
import { isUploadKitError, UploadKitError } from '../types/errors';
import { appendAssetToFormData } from './asset';
import { createNetworkUploadError, parseClientUploadError } from './errors';
import type { UploadableAsset } from './types';

export interface XhrUploadOptions {
  headers?: Record<string, string>;
  withCredentials?: boolean;
  signal?: AbortSignal;
  fallbackErrorLabel?: string;
  networkErrorLabel?: string;
  invalidResponseLabel?: string;
  abortedErrorLabel?: string;
  onUploadProgress?: (percent: number) => void;
}

export interface UploadFormFields {
  preset?: string;
  folder?: string;
  bucket?: string;
  altText?: string;
  customFilename?: string;
  outputFormat?: ExplicitOutputFormat;
  quality?: number;
  maxDimensions?: ImageDimensions;
  aspectRatio?: Exclude<ImageAspectRatio, 'auto'>;
  crop?: CropStrategy;
  metadata?: Record<string, string>;
}

const MAX_ERROR_BODY_LENGTH = 160;

function stripHtmlElementBlocks(input: string, tagName: string): string {
  const open = `<${tagName}`, close = `</${tagName}`, lower = input.toLowerCase();
  let out = '', pos = 0;
  while (pos < input.length) {
    const start = lower.indexOf(open, pos);
    if (start === -1) return out + input.slice(pos);
    out += input.slice(pos, start) + ' ';
    const closeStart = lower.indexOf(close, start + open.length);
    if (closeStart === -1) return out;
    const closeEnd = input.indexOf('>', closeStart + close.length);
    pos = closeEnd === -1 ? input.length : closeEnd + 1;
  }
  return out;
}

function stripHtmlTags(input: string): string {
  let out = '', inTag = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '<') { inTag = true; out += ' '; }
    else if (ch === '>') inTag = false;
    else if (!inTag) out += ch;
  }
  return out;
}

function sanitizeRawErrorBody(rawBody: string): string {
  const trimmed = rawBody.trim();
  if (!trimmed) return '';

  const looksLikeHtml =
    /<(?:!doctype|html|head|body|title|h[1-6]|p|div|span|center|hr)\b/i.test(
      trimmed,
    );

  let cleaned = trimmed;
  if (looksLikeHtml) {
    const titleMatch = trimmed.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const h1Match = trimmed.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    const source = h1Match?.[1] || titleMatch?.[1] || trimmed;
    const withoutStyle = stripHtmlElementBlocks(source, 'style');
    const withoutScript = stripHtmlElementBlocks(withoutStyle, 'script');
    cleaned = stripHtmlTags(withoutScript).replace(/\s+/g, ' ').trim();
  }

  if (cleaned.length > MAX_ERROR_BODY_LENGTH) {
    return `${cleaned.slice(0, MAX_ERROR_BODY_LENGTH).trimEnd()}…`;
  }
  return cleaned;
}

export function createUploadAbortError(message = 'Upload cancelled'): UploadKitError {
  const err = new UploadKitError(message, {
    code: 'UPLOAD_CANCELLED',
    status: 499,
    retryable: false,
  });
  err.name = 'AbortError';
  return err;
}

export function isUploadAbortError(err: unknown): boolean {
  if (isUploadKitError(err) && err.code === 'UPLOAD_CANCELLED') return true;
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  );
}

export function parseErrorPayload(
  status: number,
  rawBody: string,
  fallbackLabel = 'Upload failed',
): string {
  const statusInfo = `status ${status}`;
  let parsed: Record<string, unknown> | undefined;
  try {
    const json = JSON.parse(rawBody);
    if (json && typeof json === 'object') {
      parsed = json as Record<string, unknown>;
    }
  } catch {
    parsed = undefined;
  }

  const candidateKeys = ['error', 'message', 'detail', 'details'] as const;
  if (parsed) {
    for (const key of candidateKeys) {
      const val = parsed[key];
      if (typeof val === 'string' && val.trim()) {
        return `${val.trim()} (${statusInfo})`;
      }
    }
  }

  const cleanedBody = rawBody ? sanitizeRawErrorBody(rawBody) : '';
  if (cleanedBody) {
    return `${cleanedBody} (${statusInfo})`;
  }

  return `${fallbackLabel} (${statusInfo})`;
}

export function createHttpUploadError(
  status: number,
  rawBody: string,
  fallbackLabel = 'Upload failed',
): UploadKitError {
  const formatted = parseErrorPayload(status, rawBody, fallbackLabel);
  const parsed = parseClientUploadError(status, rawBody, formatted);
  if (parsed.message.includes(`status ${status}`)) {
    return parsed;
  }
  return new UploadKitError(formatted, {
    code: parsed.code,
    status: parsed.status,
    retryable: parsed.retryable,
    metadata: parsed.metadata,
  });
}

export function buildUploadFormData(
  file: UploadableAsset,
  fields: UploadFormFields = {},
): FormData {
  const {
    preset, folder, bucket, altText, customFilename, outputFormat,
    quality, maxDimensions, aspectRatio, crop, metadata,
  } = fields;

  const formData = new FormData();
  appendAssetToFormData(formData, 'file', file);
  if (preset) formData.append('preset', preset);
  if (folder) formData.append('folder', folder);
  if (bucket) formData.append('bucket', bucket);
  if (altText) formData.append('altText', altText);
  if (customFilename) formData.append('customFilename', customFilename);
  if (outputFormat) formData.append('outputFormat', outputFormat);
  if (quality !== undefined) formData.append('quality', String(quality));
  if (maxDimensions) {
    formData.append('maxWidth', String(maxDimensions.width));
    formData.append('maxHeight', String(maxDimensions.height));
  }
  if (aspectRatio !== undefined) formData.append('aspectRatio', String(aspectRatio));
  if (crop) formData.append('crop', crop);
  if (metadata && Object.keys(metadata).length > 0) {
    formData.append('metadata', JSON.stringify(metadata));
  }

  return formData;
}

export function uploadViaXhr(
  endpoint: string,
  formData: FormData,
  options: XhrUploadOptions = {},
): Promise<UploadedImageData> {
  const fallbackLabel = options.fallbackErrorLabel || 'Upload failed';
  const networkLabel =
    options.networkErrorLabel || 'Network error during image upload';
  const invalidJsonLabel =
    options.invalidResponseLabel ||
    'Invalid JSON response from upload endpoint';
  const abortedLabel = options.abortedErrorLabel || 'Upload cancelled';

  if (options.signal?.aborted) {
    return Promise.reject(createUploadAbortError(abortedLabel));
  }

  if (typeof XMLHttpRequest === 'undefined') {
    return fetch(endpoint, {
      method: 'POST',
      body: formData,
      headers: options.headers,
      credentials: options.withCredentials ? 'include' : 'same-origin',
      signal: options.signal,
    })
      .catch((err: unknown) => {
        if (options.signal?.aborted || isUploadAbortError(err)) {
          throw createUploadAbortError(abortedLabel);
        }
        if (isUploadKitError(err)) throw err;
        throw createNetworkUploadError(networkLabel, err);
      })
      .then(async (res) => {
        const text = await res.text();
        if (!res.ok) {
          throw createHttpUploadError(res.status, text, fallbackLabel);
        }
        try {
          return JSON.parse(text) as UploadedImageData;
        } catch {
          throw new UploadKitError(invalidJsonLabel, {
            code: 'PROCESSING_FAILED',
            status: res.status || 502,
            retryable: false,
          });
        }
      });
  }

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', endpoint, true);
    xhr.withCredentials = Boolean(options.withCredentials);

    if (options.headers) {
      for (const [key, value] of Object.entries(options.headers)) {
        xhr.setRequestHeader(key, value);
      }
    }

    const onSignalAbort = () => xhr.abort();
    options.signal?.addEventListener('abort', onSignalAbort, { once: true });
    const cleanup = () => options.signal?.removeEventListener('abort', onSignalAbort);

    if (xhr.upload) {
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) {
          const pct = Math.min(85, Math.round((event.loaded / event.total) * 85));
          options.onUploadProgress?.(pct);
        }
      };
    }

    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as UploadedImageData);
        } catch {
          reject(
            new UploadKitError(invalidJsonLabel, {
              code: 'PROCESSING_FAILED',
              status: xhr.status || 502,
              retryable: false,
            }),
          );
        }
      } else {
        reject(createHttpUploadError(xhr.status, xhr.responseText, fallbackLabel));
      }
    };

    xhr.onerror = () => {
      cleanup();
      reject(createNetworkUploadError(networkLabel));
    };

    xhr.onabort = () => {
      cleanup();
      reject(createUploadAbortError(abortedLabel));
    };

    xhr.send(formData);
  });
}
