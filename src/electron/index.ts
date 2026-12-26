import type { UploadedImageData } from '../types/upload';

export const IMAGE_CHANNEL = 'img-upload-kit:v1';
export type SyncState = 'local' | 'queued' | 'sending' | 'synced' | 'failed' | 'unconfirmed';
export interface DesktopImage extends UploadedImageData {
  id: string;
  state: SyncState;
  remoteUrl?: string;
}
export interface ImageRequest {
  requestId: string;
  bytes: Uint8Array;
  type: string;
  preset?: string;
  altText?: string;
  quality?: number;
  outputFormat?: 'webp' | 'avif' | 'jpeg' | 'png';
}
export interface DesktopBridge {
  save(input: ImageRequest): Promise<DesktopImage>;
  list(): Promise<DesktopImage[]>;
  remove(id: string): Promise<void>;
  upload(id: string): Promise<DesktopImage>;
  cancel(id: string): Promise<void>;
  subscribe(listener: () => void): () => void;
}
export type DesktopAction = Exclude<keyof DesktopBridge, 'subscribe'>;
export const isImageId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
