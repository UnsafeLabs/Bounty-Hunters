import { useEffect, useState } from "react";

export type Theme = "light" | "dark";
export type ThemeMode = "light" | "dark" | "system";

/**
 * Hook for the web app to synchronize with the Electron theme system.
 * Listens for theme updates via IPC and applies them to the document.
 */
export function useElectronTheme() {
  const [theme, setTheme] = useState<Theme>("light");
  const [themeMode, setThemeModeState] = useState<ThemeMode>("system");

  useEffect(() => {
    // @ts-ignore - window.electron is injected by preload script
    const electron = window.electron;

    if (electron) {
      // Fetch initial theme mode setting
      electron.getThemeMode?.().then((mode: ThemeMode) => {
        setThemeModeState(mode);
      });

      // Subscribe to theme updates from the main process
      const unsubscribe = electron.onThemeUpdated?.((resolvedTheme: Theme) => {
        setTheme(resolvedTheme);
        applyThemeToDocument(resolvedTheme);
      });

      // Notify main process that renderer is ready to receive the current theme
      electron.rendererReady?.();

      return () => {
        unsubscribe?.();
      };
    }
  }, []);

  const setThemeMode = (mode: ThemeMode) => {
    setThemeModeState(mode);
    // @ts-ignore
    window.electron?.setTheme(mode);
  };

  const applyThemeToDocument = (resolvedTheme: Theme) => {
    if (resolvedTheme === "dark") {
      document.documentElement.classList.add("dark");
      document.documentElement.style.colorScheme = "dark";
    } else {
      document.documentElement.classList.remove("dark");
      document.documentElement.style.colorScheme = "light";
    }
  };

  return { theme, themeMode, setThemeMode };
}