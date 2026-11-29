import { describe, it, expect, vi, beforeEach } from "vitest";
import { nativeTheme, ipcMain, webContents } from "electron";
import { syncAppearance } from "./theme";

vi.mock("electron", () => ({
  nativeTheme: {
    themeSource: "system",
    shouldUseDarkColors: false,
    on: vi.fn(),
  },
  ipcMain: {
    on: vi.fn(),
    handle: vi.fn(),
  },
  webContents: {
    getAllWebContents: vi.fn().mockReturnValue([]),
  },
}));

vi.mock("electron-store", () => {
  return {
    default: vi.fn().mockImplementation(() => ({
      get: vi.fn().mockReturnValue("system"),
      set: vi.fn(),
    })),
  };
});

describe("theme system", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should initialize with saved theme from store", () => {
    syncAppearance();
    expect(nativeTheme.themeSource).toBe("system");
  });

  it("should handle set-theme IPC and update nativeTheme", () => {
    syncAppearance();
    const setThemeCallback = (ipcMain.on as any).mock.calls.find(
      (call: any) => call[0] === "set-theme"
    )[1];
    
    setThemeCallback({}, "dark");
    expect(nativeTheme.themeSource).toBe("dark");
  });

  it("should register a listener for OS theme updates", () => {
    syncAppearance();
    expect(nativeTheme.on).toHaveBeenCalledWith("updated", expect.any(Function));
  });

  it("should provide a handler for get-theme-mode", () => {
    syncAppearance();
    expect(ipcMain.handle).toHaveBeenCalledWith("get-theme-mode", expect.any(Function));
  });
});