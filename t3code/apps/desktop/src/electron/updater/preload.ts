import { ipcRenderer } from 'electron';

export const updaterPreload = {
  onUpdateAvailable: (callback: (info: any) => void) => {
    ipcRenderer.on('update:available', (_, info) => callback(info));
  },
  onDownloadProgress: (callback: (progress: any) => void) => {
    ipcRenderer.on('update:download-progress', (_, progress) => callback(progress));
  },
  onUpdateDownloaded: (callback: (info: any) => void) => {
    ipcRenderer.on('update:downloaded', (_, info) => callback(info));
  },
  onUpdateError: (callback: (error: string) => void) => {
    ipcRenderer.on('update:error', (_, error) => callback(error));
  },
  checkUpdates: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  skipVersion: (version: string) => ipcRenderer.invoke('update:skip', version),
  deferUpdate: () => ipcRenderer.invoke('update:defer'),
};