// @effect-diagnostics nodeBuiltinImport:off preferSchemaOverJson:off
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, vi } from "vitest";

const { onMock, removeListenerMock, themeState } = vi.hoisted(() => ({
  onMock: vi.fn(),
  removeListenerMock: vi.fn(),
  themeState: {
    shouldUseDarkColors: true,
    themeSource: "system",
  },
}));

let userDataDir = "";

vi.mock("electron", () => ({
  app: {
    getPath: () => userDataDir,
  },
  nativeTheme: {
    get shouldUseDarkColors() {
      return themeState.shouldUseDarkColors;
    },
    set themeSource(value: string) {
      themeState.themeSource = value;
    },
    on: onMock,
    removeListener: removeListenerMock,
  },
}));

import * as ElectronTheme from "./ElectronTheme.ts";

async function createUserDataDir() {
  const dir = await mkdtemp(join(tmpdir(), "t3code-theme-"));
  userDataDir = dir;
  return dir;
}

describe("ElectronTheme", () => {
  beforeEach(async () => {
    onMock.mockClear();
    removeListenerMock.mockClear();
    themeState.shouldUseDarkColors = true;
    themeState.themeSource = "system";
    await createUserDataDir();
  });

  it.effect("scopes native theme update listeners", () =>
    Effect.gen(function* () {
      const listener = vi.fn();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const electronTheme = yield* ElectronTheme.ElectronTheme;
          yield* electronTheme.onUpdated(listener);
        }),
      );

      assert.deepEqual(onMock.mock.calls, [["updated", listener]]);
      assert.deepEqual(removeListenerMock.mock.calls, [["updated", listener]]);
    }).pipe(Effect.provide(ElectronTheme.layer)),
  );

  it.effect("defaults the stored theme to system when no file exists", () =>
    Effect.gen(function* () {
      const electronTheme = yield* ElectronTheme.ElectronTheme;
      const stored = yield* electronTheme.getStoredTheme;
      assert.equal(stored, "system");
    }).pipe(Effect.provide(ElectronTheme.layer)),
  );

  it.effect("defaults the stored theme to system when the file is invalid", () =>
    Effect.gen(function* () {
      yield* Effect.tryPromise(() =>
        writeFile(join(userDataDir, "theme.json"), "{not json", "utf-8"),
      );

      const electronTheme = yield* ElectronTheme.ElectronTheme;
      const stored = yield* electronTheme.getStoredTheme;
      assert.equal(stored, "system");
    }).pipe(Effect.provide(ElectronTheme.layer)),
  );

  it.effect("reads the persisted theme from the store file", () =>
    Effect.gen(function* () {
      yield* Effect.tryPromise(() =>
        writeFile(join(userDataDir, "theme.json"), JSON.stringify({ theme: "dark" }), "utf-8"),
      );

      const electronTheme = yield* ElectronTheme.ElectronTheme;
      const stored = yield* electronTheme.getStoredTheme;
      assert.equal(stored, "dark");
    }).pipe(Effect.provide(ElectronTheme.layer)),
  );

  it.effect("persists the theme and updates nativeTheme on setSource", () =>
    Effect.gen(function* () {
      const electronTheme = yield* ElectronTheme.ElectronTheme;
      yield* electronTheme.setSource("light");

      assert.equal(themeState.themeSource, "light");
      const contents = yield* Effect.tryPromise(() =>
        readFile(join(userDataDir, "theme.json"), "utf-8"),
      );
      assert.deepEqual(JSON.parse(contents), { theme: "light" });

      const stored = yield* electronTheme.getStoredTheme;
      assert.equal(stored, "light");
    }).pipe(Effect.provide(ElectronTheme.layer)),
  );

  it.effect("applies the stored theme to nativeTheme on applyStoredTheme", () =>
    Effect.gen(function* () {
      yield* Effect.tryPromise(() =>
        writeFile(join(userDataDir, "theme.json"), JSON.stringify({ theme: "dark" }), "utf-8"),
      );

      const electronTheme = yield* ElectronTheme.ElectronTheme;
      yield* electronTheme.applyStoredTheme;
      assert.equal(themeState.themeSource, "dark");
    }).pipe(Effect.provide(ElectronTheme.layer)),
  );

  it.effect("falls back to system when applying a missing store file", () =>
    Effect.gen(function* () {
      const electronTheme = yield* ElectronTheme.ElectronTheme;
      yield* electronTheme.applyStoredTheme;
      assert.equal(themeState.themeSource, "system");
    }).pipe(Effect.provide(ElectronTheme.layer)),
  );
});
