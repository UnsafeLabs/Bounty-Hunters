import React, { useEffect, useState } from 'react';
import {
  Dialog,
  DialogPanel,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogPopup,
  DialogHeader,
} from './ui/dialog';
import { Button } from './ui/button';

// Simple Progress component inline to avoid missing dependency issues
const Progress = ({ value }: { value: number }) => (
  <div className="relative h-4 w-full overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
    <div
      className="h-full bg-blue-600 transition-all"
      style={{ width: `${value}%` }}
    />
  </div>
);

interface UpdateInfo {
  version: string;
  releaseNotes?: string | Array<{ note: string }>;
}

interface DownloadProgress {
  percent: number;
  bytesDownloaded: number;
  totalBytes: number;
}

export function UpdateDialog() {
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null);
  const [status, setStatus] = useState<'available' | 'downloading' | 'downloaded' | 'idle'>('idle');

  useEffect(() => {
    // @ts-ignore - electron might be injected via preload
    const ipcRenderer = (window as any).electron?.ipcRenderer;
    if (!ipcRenderer) return;

    const availableHandler = (_: any, info: UpdateInfo) => {
      setUpdateInfo(info);
      setStatus('available');
    };
    const progressHandler = (_: any, progress: DownloadProgress) => {
      setDownloadProgress(progress);
      setStatus('downloading');
    };
    const downloadedHandler = () => {
      setStatus('downloaded');
    };
    const errorHandler = (_: any, error: string) => {
      console.error('Update error:', error);
      setStatus('idle');
    };

    ipcRenderer.on('update:available', availableHandler);
    ipcRenderer.on('update:download-progress', progressHandler);
    ipcRenderer.on('update:downloaded', downloadedHandler);
    ipcRenderer.on('update:error', errorHandler);

    return () => {
      ipcRenderer.removeListener('update:available', availableHandler);
      ipcRenderer.removeListener('update:download-progress', progressHandler);
      ipcRenderer.removeListener('update:downloaded', downloadedHandler);
      ipcRenderer.removeListener('update:error', errorHandler);
    };
  }, []);

  const handleDownload = () => {
    (window as any).electron?.ipcRenderer.invoke('update:download');
  };

  const handleInstall = () => {
    (window as any).electron?.ipcRenderer.invoke('update:install');
  };

  const handleSkip = () => {
    if (updateInfo) {
      (window as any).electron?.ipcRenderer.invoke('update:skip', updateInfo.version);
      setUpdateInfo(null);
      setStatus('idle');
    }
  };

  const handleDefer = () => {
    (window as any).electron?.ipcRenderer.invoke('update:defer');
    setUpdateInfo(null);
    setStatus('idle');
  };

  if (!updateInfo || status === 'idle') return null;

  const releaseNotes = typeof updateInfo.releaseNotes === 'string' 
    ? updateInfo.releaseNotes 
    : Array.isArray(updateInfo.releaseNotes) 
      ? updateInfo.releaseNotes.map(n => typeof n === 'string' ? n : n.note).join('\n')
      : 'No release notes available.';

  return (
    <Dialog open={status !== 'idle'} onOpenChange={() => {}}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>Update Available: v{updateInfo.version}</DialogTitle>
          <DialogDescription>
            A new version of the app is available.
          </DialogDescription>
        </DialogHeader>
        
        <DialogPanel className="space-y-4">
          <div className="max-h-40 overflow-y-auto rounded border border-border/50 bg-muted/30 p-3 text-xs">
            <h4 className="font-semibold mb-2">Release Notes:</h4>
            <div className="whitespace-pre-wrap text-muted-foreground">{releaseNotes}</div>
          </div>

          {status === 'downloading' && downloadProgress && (
            <div className="space-y-2">
              <Progress value={downloadProgress.percent} />
              <div className="flex justify-between text-[10px] text-muted-foreground">
                <span>{Math.round(downloadProgress.percent)}%</span>
                <span>
                  { (downloadProgress.bytesDownloaded / 1024 / 1024).toFixed(1) } MB / { (downloadProgress.totalBytes / 1024 / 1024).toFixed(1) } MB
                </span>
              </div>
            </div>
          )}
        </DialogPanel>

        <DialogFooter>
          {status === 'available' && (
            <>
              <Button variant="outline" size="sm" onClick={handleSkip}>Skip</Button>
              <Button variant="outline" size="sm" onClick={handleDefer}>Later</Button>
              <Button size="sm" onClick={handleDownload}>Download Now</Button>
            </>
          )}
          {status === 'downloading' && (
            <Button size="sm" disabled className="w-full">Downloading...</Button>
          )}
          {status === 'downloaded' && (
            <Button size="sm" onClick={handleInstall} className="w-full">Install and Restart</Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}