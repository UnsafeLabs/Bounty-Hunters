import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("electron", {
  setTheme: (mode: string) => ipcRenderer.send("set-theme", mode),
  getThemeMode: () => ipcRenderer.invoke("get-theme-mode"),
  rendererReady: () => ipcRenderer.send("renderer-ready"),
  onThemeUpdated: (callback: (theme: "light" | "dark") => void) => {
    const listener = (_event: any, theme: "light" | "dark") => callback(theme);
    ipcRenderer.on("theme-updated", listener);
    return () => {
      ipcRenderer.removeListener("theme-updated", listener);
    };
  },
});