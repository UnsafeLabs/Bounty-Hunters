import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { vi } from "vitest";

import type * as Electron from "electron";

import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTray from "../electron/ElectronTray.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopTray from "./DesktopTray.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

vi.mock("electron", () => ({
  Tray: class {
    destroy(): void {}
  },
  Menu: { buildFromTemplate: () => ({}) },
  nativeImage: { createFromBuffer: () => ({}) },
}));

function makeFakeWindow() {
  const window = {
    focus: vi.fn(),
    hide: vi.fn(),
    isDestroyed: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    restore: vi.fn(),
    show: vi.fn(),
  };
  return {
    window: window as unknown as Electron.BrowserWindow,
    hide: window.hide,
    show: window.show,
    focus: window.focus,
  };
}

const electronWindowLayer = (window: Electron.BrowserWindow) =>
  Layer.succeed(ElectronWindow.ElectronWindow, {
    create: () => Effect.die("unexpected create"),
    main: Effect.succeed(Option.some(window)),
    currentMainOrFirst: Effect.succeed(Option.some(window)),
    focusedMainOrFirst: Effect.succeed(Option.some(window)),
    setMain: () => Effect.void,
    clearMain: () => Effect.void,
    reveal: () => Effect.void,
    sendAll: () => Effect.void,
    destroyAll: Effect.void,
    syncAllAppearance: (sync) => sync(window),
  } satisfies ElectronWindow.ElectronWindowShape);

const electronAppLayer = (quitDeferred: Deferred.Deferred<void>) =>
  Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata"),
    name: Effect.succeed("T3 Code"),
    whenReady: Effect.void,
    quit: Deferred.succeed(quitDeferred, undefined).pipe(Effect.asVoid),
    exit: () => Effect.void,
    relaunch: () => Effect.void,
    setPath: () => Effect.void,
    setName: () => Effect.void,
    setAboutPanelOptions: () => Effect.void,
    setAppUserModelId: () => Effect.void,
    setDesktopName: () => Effect.void,
    setDockIcon: () => Effect.void,
    appendCommandLineSwitch: () => Effect.void,
    on: () => Effect.void,
  } satisfies ElectronApp.ElectronAppShape);

const desktopWindowLayer = (actionDeferred: Deferred.Deferred<string>) =>
  Layer.succeed(DesktopWindow.DesktopWindow, {
    createMain: Effect.die("unexpected createMain"),
    ensureMain: Effect.die("unexpected ensureMain"),
    revealOrCreateMain: Effect.die("unexpected revealOrCreateMain"),
    activate: Effect.void,
    createMainIfBackendReady: Effect.void,
    handleBackendReady: Effect.void,
    dispatchMenuAction: (action) => Deferred.succeed(actionDeferred, action).pipe(Effect.asVoid),
    syncAppearance: Effect.void,
  } satisfies DesktopWindow.DesktopWindowShape);

interface TrayRecorder {
  readonly created: Array<ElectronTray.ElectronTrayActions>;
  readonly statusUpdates: Array<{ status: string; projectName: string | null }>;
  readonly recentUpdates: Array<readonly string[]>;
}

const electronTrayLayer = (recorder: TrayRecorder) =>
  Layer.succeed(ElectronTray.ElectronTray, {
    create: (actions) =>
      Effect.sync(() => {
        recorder.created.push(actions);
      }),
    setStatus: (status, projectName) =>
      Effect.sync(() => {
        recorder.statusUpdates.push({ status, projectName });
      }),
    setRecentProjects: (projects) =>
      Effect.sync(() => {
        recorder.recentUpdates.push(projects);
      }),
    destroy: Effect.void,
  } satisfies ElectronTray.ElectronTrayShape);

function buildTestLayer(input: {
  readonly window: Electron.BrowserWindow;
  readonly quitDeferred: Deferred.Deferred<void>;
  readonly actionDeferred: Deferred.Deferred<string>;
  readonly recorder: TrayRecorder;
}) {
  return DesktopTray.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        DesktopState.layer,
        electronTrayLayer(input.recorder),
        desktopWindowLayer(input.actionDeferred),
        electronAppLayer(input.quitDeferred),
        electronWindowLayer(input.window),
      ),
    ),
  );
}

const makeRecorder = (): TrayRecorder => ({
  created: [],
  statusUpdates: [],
  recentUpdates: [],
});

describe("DesktopTray", () => {
  it.effect("configures the tray with actions wired to window, menu, and quit", () => {
    const fake = makeFakeWindow();
    const quitDeferred = Effect.runSync(Deferred.make<void>());
    const actionDeferred = Effect.runSync(Deferred.make<string>());
    const recorder = makeRecorder();
    const input = {
      window: fake.window,
      quitDeferred,
      actionDeferred,
      recorder,
    };

    return Effect.gen(function* () {
      const desktopTray = yield* DesktopTray.DesktopTray;
      yield* desktopTray.configure;

      assert.equal(recorder.created.length, 1);
      const actions = recorder.created[0]!;
      assert.equal(typeof actions.onNewChat, "function");

      yield* Effect.promise(actions.onNewChat);
      assert.equal(yield* Deferred.await(actionDeferred), "new-chat");

      yield* Effect.promise(actions.onQuit);
      assert.isNotNull(yield* Deferred.await(quitDeferred));
    }).pipe(Effect.provide(buildTestLayer(input)));
  });
});
