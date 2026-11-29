import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { app, Menu, nativeImage, Tray, type BrowserWindow } from "electron";

export type BackendStatus = "connected" | "reconnecting" | "disconnected";

export interface RecentProject {
  readonly name: string;
  readonly path?: string;
}

export interface ElectronTrayOptions {
  readonly getWindow: () => BrowserWindow | null;
  readonly onNewChat?: () => void;
  readonly onOpenProject?: (project: RecentProject) => void;
  readonly onQuit?: () => void;
  readonly initialStatus?: BackendStatus;
  readonly initialProjectName?: string | null;
  readonly initialRecentProjects?: readonly RecentProject[];
  readonly platform?: string;
}

export function formatTrayTooltip(status: BackendStatus, projectName?: string | null): string {
  const statusDisplay = status.charAt(0).toUpperCase() + status.slice(1);
  if (projectName && projectName.trim() !== "") {
    return `T3 Code - ${statusDisplay} (${projectName})`;
  }
  return `T3 Code - ${statusDisplay}`;
}

export function createStatusIcon(status: BackendStatus): Electron.NativeImage {
  const colors: Record<BackendStatus, string> = {
    connected: "#22c55e",
    reconnecting: "#eab308",
    disconnected: "#ef4444",
  };
  const color = colors[status] || colors.disconnected;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="${color}"/></svg>`;
  const dataUrl = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
  if (typeof nativeImage !== "undefined" && nativeImage.createFromDataURL) {
    return nativeImage.createFromDataURL(dataUrl);
  }
  return {} as Electron.NativeImage;
}

export class TrayManager {
  private tray: Tray | null = null;
  private status: BackendStatus;
  private activeProjectName: string | null;
  private recentProjects: RecentProject[];
  private isDestroyed = false;
  private readonly platform: string;
  private readonly getWindow: () => BrowserWindow | null;
  private readonly onNewChat?: () => void;
  private readonly onOpenProject?: (project: RecentProject) => void;
  private readonly onQuit?: () => void;

  constructor(options: ElectronTrayOptions) {
    this.getWindow = options.getWindow;
    this.onNewChat = options.onNewChat;
    this.onOpenProject = options.onOpenProject;
    this.onQuit = options.onQuit;
    this.status = options.initialStatus ?? "connected";
    this.activeProjectName = options.initialProjectName ?? null;
    this.recentProjects = [...(options.initialRecentProjects ?? [])];
    this.platform = options.platform ?? process.platform;

    this.init();
  }

  private init() {
    const icon = createStatusIcon(this.status);
    this.tray = new Tray(icon);
    this.updateToolTip();
    this.updateContextMenu();

    this.tray.on("click", () => {
      if (this.platform === "darwin") {
        this.toggleWindow();
      } else {
        this.showWindow();
      }
    });

    this.tray.on("right-click", () => {
      const menu = this.buildMenu();
      if (this.tray && !this.isDestroyed) {
        this.tray.popUpContextMenu(menu);
      }
    });
  }

  public toggleWindow() {
    const win = this.getWindow();
    if (!win) return;
    if (win.isVisible() && !win.isMinimized()) {
      win.hide();
    } else {
      if (win.isMinimized()) {
        win.restore();
      }
      win.show();
      win.focus();
    }
  }

  public showWindow() {
    const win = this.getWindow();
    if (!win) return;
    if (win.isMinimized()) {
      win.restore();
    }
    win.show();
    win.focus();
  }

  public setStatus(status: BackendStatus) {
    this.status = status;
    if (this.tray && !this.isDestroyed) {
      const icon = createStatusIcon(status);
      this.tray.setImage(icon);
      this.updateToolTip();
    }
  }

  public setActiveProject(projectName: string | null) {
    this.activeProjectName = projectName;
    this.updateToolTip();
  }

  public setRecentProjects(projects: readonly RecentProject[]) {
    this.recentProjects = [...projects];
    this.updateContextMenu();
  }

  public getStatus(): BackendStatus {
    return this.status;
  }

  public getActiveProject(): string | null {
    return this.activeProjectName;
  }

  public getRecentProjects(): readonly RecentProject[] {
    return this.recentProjects.slice(0, 5);
  }

  public getToolTip(): string {
    return formatTrayTooltip(this.status, this.activeProjectName);
  }

  public buildMenu(): Electron.Menu {
    const recentSubmenu =
      this.recentProjects.length > 0
        ? this.recentProjects.slice(0, 5).map((project) => ({
            label: project.name,
            click: () => {
              this.showWindow();
              this.onOpenProject?.(project);
            },
          }))
        : [{ label: "No Recent Projects", enabled: false }];

    const template: Electron.MenuItemConstructorOptions[] = [
      {
        label: "Show/Hide Window",
        click: () => {
          this.toggleWindow();
        },
      },
      {
        label: "New Chat",
        click: () => {
          this.showWindow();
          this.onNewChat?.();
        },
      },
      {
        label: "Open Recent Project",
        submenu: recentSubmenu,
      },
      { type: "separator" },
      {
        label: "Quit",
        click: () => {
          this.destroy();
          if (this.onQuit) {
            this.onQuit();
          } else if (typeof app !== "undefined" && app?.quit) {
            app.quit();
          }
        },
      },
    ];

    return Menu.buildFromTemplate(template);
  }

  private updateContextMenu() {
    if (this.tray && !this.isDestroyed) {
      const menu = this.buildMenu();
      if (this.platform !== "darwin") {
        this.tray.setContextMenu(menu);
      }
    }
  }

  public destroy() {
    if (!this.isDestroyed && this.tray) {
      this.tray.destroy();
      this.isDestroyed = true;
    }
  }
}

export interface ElectronTrayShape {
  readonly createTray: (options: ElectronTrayOptions) => Effect.Effect<TrayManager>;
}

export class ElectronTray extends Context.Service<ElectronTray, ElectronTrayShape>()(
  "t3/desktop/ElectronTray",
) {}

export const layer = Layer.succeed(
  ElectronTray,
  ElectronTray.of({
    createTray: (options) => Effect.sync(() => new TrayManager(options)),
  }),
);