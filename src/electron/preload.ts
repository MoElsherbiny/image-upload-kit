import { IMAGE_CHANNEL, type DesktopBridge } from './index';

interface PreloadPort {
  invoke(channel: string, action: string, payload?: unknown): Promise<unknown>;
  on(channel: string, callback: () => void): unknown;
  removeListener(channel: string, callback: () => void): unknown;
}

/** Bundle this helper with the host preload. No raw IPC/event object crosses the bridge. */
export function createImageBridge(ipc: PreloadPort, maxBytes = 10 * 1024 * 1024): DesktopBridge {
  function call<K extends Exclude<keyof DesktopBridge, 'subscribe'>>(action: K, payload?: unknown) {
    return ipc.invoke(IMAGE_CHANNEL, action, payload) as ReturnType<DesktopBridge[K]>;
  }
  return {
    save: ({ requestId, bytes, type, preset, quality, outputFormat, altText }) => {
      if (!(bytes instanceof Uint8Array) || bytes.buffer.byteLength > maxBytes)
        return Promise.reject(new Error('INVALID_IMAGE_SIZE'));
      return call('save', { requestId, bytes, type, preset, quality, outputFormat, altText });
    },
    list: () => call('list'),
    upload: id => call('upload', id),
    cancel: id => call('cancel', id),
    remove: id => call('remove', id),
    subscribe(listener) {
      const refresh = () => listener();
      const channel = IMAGE_CHANNEL + ':changed';
      ipc.on(channel, refresh);
      return () => ipc.removeListener(channel, refresh);
    },
  };
}
