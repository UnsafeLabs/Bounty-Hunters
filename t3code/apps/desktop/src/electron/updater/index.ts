import { autoUpdater, UpdateInfo } from 'electron-updater';
import { ipcMain, BrowserWindow } from 'electron';
import { updaterStore } from './store';
import { shouldShowUpdate } from './logic';

export function initUpdater(mainWindow: BrowserWindow) {
  autoUpdater.autoDownload = false;
  autoUpdater.logger = console;

  autoUpdater.on('checking-for-update', () => {
    console.log('Checking for update...');
  });

  autoUpdater.on('update-available', (info: UpdateInfo) => {
    if (!shouldShowUpdate(info, updaterStore)) {
      console.log('Update suppressed for version:', info.version);
      return;
    }

    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update:available', info);
    }
  });

  autoUpdater.on('update-not-available', () => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update:not-available');
    }
  });

  autoUpdater.on('error', (err) => {
    console.error('Updater error:', err);
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update:error', err.message);
    }
  });

  autoUpdater.on('download-progress', (progressObj) => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update:download-progress', {
        percent: progressObj.percent,
        bytesDownloaded: progressObj.transferred,
        totalBytes: progressObj.total,
      });
    }
  });

  autoUpdater.on('update-downloaded', (info) => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update:downloaded', info);
    }
  });

  ipcMain.handle('update:check', () => {
    return autoUpdater.checkForUpdates();
  });

  ipcMain.handle('update:download', () => {
    return autoUpdater.downloadUpdate();
  });

  ipcMain.handle('update:install', () => {
    autoUpdater.quitAndInstall();
  });

  ipcMain.handle('update:skip', (_, version: string) => {
    updaterStore.set('skippedVersion', version);
  });

  ipcMain.handle('update:defer', () => {
    const twentyFourHours = 24 * 60 * 60 * 1000;
    updaterStore.set('deferredUntil', Date.now() + twentyFourHours);
  });
}