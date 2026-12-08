// @effect-diagnostics nodeBuiltinImport:off
import type { DesktopTrayStatus } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { deflateSync } from "node:zlib";

import * as Electron from "electron";

export const TRAY_ICON_SIZE = 16;
export const TRAY_DOT_DIAMETER = 10;
export const RECENT_PROJECT_LIMIT = 5;

export type TrayStatusTone = "connected" | "reconnecting" | "disconnected";

const TRAY_STATUS_COLORS: Record<TrayStatusTone, string> = {
  connected: "#22c55e",
  reconnecting: "#eab308",
  disconnected: "#ef4444",
};

const TRAY_STATUS_LABELS: Record<TrayStatusTone, string> = {
  connected: "Connected",
  reconnecting: "Reconnecting",
  disconnected: "Disconnected",
};

export function resolveTrayStatusTone(status: DesktopTrayStatus): TrayStatusTone {
  switch (status) {
    case "connected":
      return "connected";
    case "reconnecting":
    case "connecting":
    case "error":
      return "reconnecting";
    case "disconnected":
    case "offline":
      return "disconnected";
  }
}

export function resolveTrayStatusColor(status: DesktopTrayStatus): string {
  return TRAY_STATUS_COLORS[resolveTrayStatusTone(status)];
}

export function resolveTrayTooltip(status: DesktopTrayStatus, projectName: string | null): string {
  const label = TRAY_STATUS_LABELS[resolveTrayStatusTone(status)];
  const trimmedProjectName = projectName?.trim();
  return trimmedProjectName ? `${label} — ${trimmedProjectName}` : label;
}

export function pushRecentProject(
  recent: readonly string[],
  projectName: string,
  limit: number = RECENT_PROJECT_LIMIT,
): readonly string[] {
  const trimmed = projectName.trim();
  if (!trimmed) {
    return recent.slice(0, limit);
  }
  return [trimmed, ...recent.filter((candidate) => candidate !== trimmed)].slice(0, limit);
}

const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

function hexColorToRgb(hex: string): readonly [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  return value >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value = (crcTable[(value ^ byte) & 0xff] ?? 0) ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  for (let index = 0; index < type.length; index += 1) {
    chunk[4 + index] = type.charCodeAt(index);
  }
  chunk.set(data, 8);
  view.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));
  return chunk;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/**
 * Renders the status-dot tray icon as a 16×16 RGBA PNG with a tiny
 * node:zlib-backed PNG encoder so the desktop bundle needs no image assets.
 */
export function encodeTrayIconPng(color: string): Buffer {
  const [red, green, blue] = hexColorToRgb(color);
  const radius = TRAY_DOT_DIAMETER / 2;
  const center = TRAY_ICON_SIZE / 2;

  const rawRows = new Uint8Array(TRAY_ICON_SIZE * (1 + TRAY_ICON_SIZE * 4));
  let rawOffset = 0;
  for (let y = 0; y < TRAY_ICON_SIZE; y += 1) {
    rawRows[rawOffset] = 0; // PNG filter type: None
    rawOffset += 1;
    for (let x = 0; x < TRAY_ICON_SIZE; x += 1) {
      const distance = Math.hypot(x + 0.5 - center, y + 0.5 - center);
      const coverage = Math.min(Math.max(radius - distance + 0.5, 0), 1);
      rawRows[rawOffset] = Math.round(red * coverage);
      rawOffset += 1;
      rawRows[rawOffset] = Math.round(green * coverage);
      rawOffset += 1;
      rawRows[rawOffset] = Math.round(blue * coverage);
      rawOffset += 1;
      rawRows[rawOffset] = Math.round(255 * coverage);
      rawOffset += 1;
    }
  }

  const header = new Uint8Array(13);
  const headerView = new DataView(header.buffer);
  headerView.setUint32(0, TRAY_ICON_SIZE);
  headerView.setUint32(4, TRAY_ICON_SIZE);
  header[8] = 8; // bit depth
  header[9] = 6; // color type: RGBA

  const ihdr = pngChunk("IHDR", header);
  const idat = pngChunk("IDAT", deflateSync(rawRows));
  const iend = pngChunk("IEND", new Uint8Array(0));

  return Buffer.from(concatBytes([PNG_SIGNATURE, ihdr, idat, iend]));
}

const trayIconPngCache = new Map<TrayStatusTone, Buffer>();

function getTrayIconPng(tone: TrayStatusTone): Buffer {
  const cached = trayIconPngCache.get(tone);
  if (cached) {
    return cached;
  }
  const png = encodeTrayIconPng(TRAY_STATUS_COLORS[tone]);
  trayIconPngCache.set(tone, png);
  return png;
}

export interface TrayClickBehaviorInput {
  readonly platform: string;
}

export function resolveTrayClickBehavior(input: TrayClickBehaviorInput): "toggle" | "showOrFocus" {
  return input.platform === "darwin" ? "toggle" : "showOrFocus";
}

export interface TrayContextMenuTemplateInput {
  readonly windowVisible: boolean;
  readonly recentProjects: readonly string[];
  readonly onShowOrFocus: () => Promise<void>;
  readonly onToggle: () => Promise<void>;
  readonly onNewChat: () => Promise<void>;
  readonly onOpenProject: (projectName: string) => Promise<void>;
  readonly onQuit: () => Promise<void>;
}

export function buildTrayContextMenuTemplate(
  input: TrayContextMenuTemplateInput,
): Electron.MenuItemConstructorOptions[] {
  const recentProjectItems = input.recentProjects.map((projectName) => ({
    label: projectName,
    click: () => {
      void input.onOpenProject(projectName);
    },
  }));

  return [
    {
      label: input.windowVisible ? "Hide Window" : "Show Window",
      click: () => {
        void (input.windowVisible ? input.onToggle() : input.onShowOrFocus());
      },
    },
    {
      label: "New Chat",
      click: () => {
        void input.onNewChat();
      },
    },
    { type: "separator" },
    ...(input.recentProjects.length === 0
      ? [{ enabled: false, label: "Open Recent Project" }]
      : [
          {
            label: "Open Recent Project",
            submenu: recentProjectItems,
          },
        ]),
    { type: "separator" },
    {
      label: "Quit",
      click: () => {
        void input.onQuit();
      },
    },
  ];
}

export interface ElectronTrayActions {
  readonly onShowOrFocus: () => Promise<void>;
  readonly onToggle: () => Promise<void>;
  readonly onNewChat: () => Promise<void>;
  readonly onOpenProject: (projectName: string) => Promise<void>;
  readonly onQuit: () => Promise<void>;
  readonly isWindowVisible: () => Promise<boolean>;
}

export interface ElectronTrayShape {
  readonly create: (actions: ElectronTrayActions) => Effect.Effect<void>;
  readonly setStatus: (
    status: DesktopTrayStatus,
    projectName: string | null,
  ) => Effect.Effect<void>;
  readonly setRecentProjects: (projects: readonly string[]) => Effect.Effect<void>;
  readonly destroy: Effect.Effect<void>;
}

type ElectronTrayMethodReturn = Effect.fn.Return<void, never, never>;

export class ElectronTray extends Context.Service<ElectronTray, ElectronTrayShape>()(
  "t3/desktop/electron/Tray",
) {}

const createTrayInstance: Effect.Effect<Electron.Tray> = Effect.sync(
  () => new Electron.Tray(Electron.nativeImage.createFromBuffer(getTrayIconPng("disconnected"))),
);

const make = Effect.gen(function* () {
  const trayRef = yield* Ref.make<Option.Option<Electron.Tray>>(Option.none());
  const statusRef = yield* Ref.make<{
    readonly status: DesktopTrayStatus;
    readonly projectName: string | null;
  }>({ status: "disconnected", projectName: null });
  const recentProjectsRef = yield* Ref.make<readonly string[]>([]);
  let actions: Option.Option<ElectronTrayActions> = Option.none();

  const syncContextMenu: Effect.Effect<void> = Effect.gen(function* () {
    const tray = yield* Ref.get(trayRef);
    const currentActions = actions;
    if (Option.isNone(tray) || Option.isNone(currentActions)) {
      return;
    }
    const recentProjects = yield* Ref.get(recentProjectsRef);
    const windowVisible = yield* Effect.promise(() => currentActions.value.isWindowVisible());
    const template = buildTrayContextMenuTemplate({
      windowVisible,
      recentProjects,
      onShowOrFocus: currentActions.value.onShowOrFocus,
      onToggle: currentActions.value.onToggle,
      onNewChat: currentActions.value.onNewChat,
      onOpenProject: currentActions.value.onOpenProject,
      onQuit: currentActions.value.onQuit,
    });
    tray.value.setContextMenu(Electron.Menu.buildFromTemplate(template));
  });

  const syncAppearance: Effect.Effect<void> = Effect.gen(function* () {
    const tray = yield* Ref.get(trayRef);
    if (Option.isNone(tray)) {
      return;
    }
    const { status, projectName } = yield* Ref.get(statusRef);
    tray.value.setImage(
      Electron.nativeImage.createFromBuffer(getTrayIconPng(resolveTrayStatusTone(status))),
    );
    tray.value.setToolTip(resolveTrayTooltip(status, projectName));
  });

  return ElectronTray.of({
    create: Effect.fn("desktop.electron.tray.create")(function* (
      nextActions: ElectronTrayActions,
    ): ElectronTrayMethodReturn {
      const existing = yield* Ref.get(trayRef);
      if (Option.isSome(existing)) {
        return;
      }
      actions = Option.some(nextActions);
      const tray = yield* createTrayInstance;
      tray.on("click", () => {
        const currentActions = actions;
        if (Option.isNone(currentActions)) {
          return;
        }
        const behavior = resolveTrayClickBehavior({ platform: process.platform });
        void (behavior === "toggle"
          ? currentActions.value.onToggle()
          : currentActions.value.onShowOrFocus());
      });
      yield* Ref.set(trayRef, Option.some(tray));
      yield* syncAppearance;
      yield* syncContextMenu;
    }),
    setStatus: Effect.fn("desktop.electron.tray.setStatus")(function* (
      status: DesktopTrayStatus,
      projectName: string | null,
    ): ElectronTrayMethodReturn {
      yield* Ref.set(statusRef, { status, projectName });
      yield* syncAppearance;
    }),
    setRecentProjects: Effect.fn("desktop.electron.tray.setRecentProjects")(function* (
      projects: readonly string[],
    ): ElectronTrayMethodReturn {
      yield* Ref.set(recentProjectsRef, projects);
      yield* syncContextMenu;
    }),
    destroy: Effect.gen(function* () {
      const tray = yield* Ref.get(trayRef);
      if (Option.isNone(tray)) {
        return;
      }
      actions = Option.none();
      yield* Ref.set(trayRef, Option.none());
      yield* Effect.sync(() => {
        tray.value.removeAllListeners("click");
        tray.value.setContextMenu(null);
        tray.value.destroy();
      });
    }).pipe(Effect.withSpan("desktop.electron.tray.destroy")),
  });
});

export const layer = Layer.effect(ElectronTray, make);
