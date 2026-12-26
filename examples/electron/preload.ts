import { contextBridge, ipcRenderer } from 'electron';
import { createImageBridge } from 'img-upload-kit/electron/preload';
contextBridge.exposeInMainWorld('images', createImageBridge(ipcRenderer));
contextBridge.exposeInMainWorld('example', {
  options: () => ipcRenderer.invoke('example:options'),
  passed: () => ipcRenderer.send('example:passed'),
});
