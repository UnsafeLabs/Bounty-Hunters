import Store from 'electron-store';

interface UpdaterStorage {
  skippedVersion?: string;
  deferredUntil?: number;
}

export const updaterStore = new Store<UpdaterStorage>({
  name: 'updater-settings',
});