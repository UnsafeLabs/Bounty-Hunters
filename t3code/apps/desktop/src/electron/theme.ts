import { nativeTheme, webContents, ipcMain } from "electron";
import Store from "electron-store";

const store = new Store();
const THEME_STORAGE_KEY = "theme-preference";
const THEME_UPDATED_CHANNEL = "theme-updated";

export type ThemeMode = "light" | "dark" | "system";

/**
 * Synchronizes the application appearance with the user's preference.
 * Supports light, dark, and system modes.
 * Persists the choice in electron-store and notifies renderers of changes.
 */
export function syncAppearance() {
  // Load persisted theme choice, defaulting to system
  const savedTheme = (store.get(THEME_STORAGE_KEY) as ThemeMode) || "system";
  nativeTheme.themeSource = savedTheme;

  // Function to notify all open windows of the resolved theme (light or dark)
  const notifyAllRenderers = () => {
    const resolvedTheme = nativeTheme.shouldUseDarkColors ? "dark" : "light";
    webContents.getAllWebContents().forEach((wc) => {
      wc.send(THEME_UPDATED_CHANNEL, resolvedTheme);
    });
  };

  // Subscribe to OS theme changes (triggered when OS preference changes or themeSource is updated)
  nativeTheme.on("updated", notifyAllRenderers);

  // Handle theme switching requests from the renderer process
  ipcMain.on("set-theme", (_event, mode: ThemeMode) => {
    if (mode === "light" || mode === "dark" || mode === "system") {
      store.set(THEME_STORAGE_KEY, mode);
      nativeTheme.themeSource = mode;
      // Manually trigger notification to ensure immediate feedback
      notifyAllRenderers();
    }
  });

  // Allow renderer to query the current theme mode setting
  ipcMain.handle("get-theme-mode", () => {
    return store.get(THEME_STORAGE_KEY, "system");
  });

  // Handle initial theme request from a newly loaded renderer
  ipcMain.on("renderer-ready", (event) => {
    const resolvedTheme = nativeTheme.shouldUseDarkColors ? "dark" : "light";
    event.sender.send(THEME_UPDATED_CHANNEL, resolvedTheme);
  });
}