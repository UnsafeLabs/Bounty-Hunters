// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

import type { DesktopTheme } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import * as Electron from "electron";

const THEME_STORE_FILE_NAME = "theme.json";
const DEFAULT_THEME: DesktopTheme = "system";

export interface ElectronThemeShape {
  readonly shouldUseDarkColors: Effect.Effect<boolean>;
  readonly getStoredTheme: Effect.Effect<DesktopTheme>;
  readonly setSource: (theme: DesktopTheme) => Effect.Effect<void>;
  readonly applyStoredTheme: Effect.Effect<void>;
  readonly onUpdated: (listener: () => void) => Effect.Effect<void, never, Scope.Scope>;
}

export class ElectronTheme extends Context.Service<ElectronTheme, ElectronThemeShape>()(
  "t3/desktop/electron/Theme",
) {}

function parseStoredTheme(value: unknown): DesktopTheme {
  if (value === "light" || value === "dark" || value === "system") {
    return value;
  }
  return DEFAULT_THEME;
}

function themeStorePath(): string {
  return `${Electron.app.getPath("userData")}/${THEME_STORE_FILE_NAME}`;
}

const make = Effect.sync(() => {
  const readStoredTheme = Effect.try({
    try: () => {
      const parsed: unknown = JSON.parse(readFileSync(themeStorePath(), "utf-8"));
      if (typeof parsed !== "object" || parsed === null) {
        throw new Error("Malformed theme store file.");
      }
      return parseStoredTheme((parsed as { theme?: unknown }).theme);
    },
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed(() => DEFAULT_THEME));

  const writeStoredTheme = (theme: DesktopTheme) =>
    Effect.try({
      try: () => {
        mkdirSync(Electron.app.getPath("userData"), { recursive: true });
        writeFileSync(themeStorePath(), `${JSON.stringify({ theme })}\n`, "utf-8");
      },
      catch: () => "theme-store-write-failed",
    }).pipe(Effect.orElseSucceed(() => undefined));

  return ElectronTheme.of({
    shouldUseDarkColors: Effect.sync(() => Electron.nativeTheme.shouldUseDarkColors),
    getStoredTheme: readStoredTheme,
    setSource: (theme) =>
      Effect.suspend(() => {
        Electron.nativeTheme.themeSource = theme;
        return writeStoredTheme(theme);
      }),
    applyStoredTheme: readStoredTheme.pipe(
      Effect.tap((theme) =>
        Effect.suspend(() => {
          Electron.nativeTheme.themeSource = theme;
          return Effect.void;
        }),
      ),
    ),
    onUpdated: (listener) =>
      Effect.acquireRelease(
        Effect.suspend(() => {
          Electron.nativeTheme.on("updated", listener);
          return Effect.void;
        }),
        () =>
          Effect.suspend(() => {
            Electron.nativeTheme.removeListener("updated", listener);
            return Effect.void;
          }),
      ),
  });
});

export const layer = Layer.effect(ElectronTheme, make);
