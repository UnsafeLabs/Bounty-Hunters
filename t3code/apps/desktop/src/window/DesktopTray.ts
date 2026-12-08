import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTray from "../electron/ElectronTray.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopWindow from "./DesktopWindow.ts";

const { logInfo: logTrayInfo } = DesktopObservability.makeComponentLogger("desktop-tray");

type DesktopTrayStatus = Parameters<ElectronTray.ElectronTrayShape["setStatus"]>[0];

export interface DesktopTrayShape {
  readonly configure: Effect.Effect<void>;
  readonly pushStatus: (
    status: DesktopTrayStatus,
    projectName: string | null,
    recentProjects: readonly string[] | undefined,
  ) => Effect.Effect<void>;
}

export class DesktopTray extends Context.Service<DesktopTray, DesktopTrayShape>()(
  "t3/desktop/Tray",
) {}

type DesktopTrayRuntimeServices =
  | DesktopState.DesktopState
  | DesktopWindow.DesktopWindow
  | ElectronApp.ElectronApp
  | ElectronTray.ElectronTray
  | ElectronWindow.ElectronWindow;

const make = Effect.gen(function* () {
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronTray = yield* ElectronTray.ElectronTray;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const state = yield* DesktopState.DesktopState;
  const recentProjectsRef = yield* Ref.make<readonly string[]>([]);
  const context = yield* Effect.context<DesktopTrayRuntimeServices>();
  const runPromise = Effect.runPromiseWith(context);

  const toggleMainWindow = (): Promise<void> =>
    runPromise(
      Effect.gen(function* () {
        const main = yield* electronWindow.currentMainOrFirst;
        yield* Effect.sync(() => {
          if (Option.isNone(main)) {
            return;
          }
          const window = main.value;
          if (window.isVisible() && !window.isMinimized()) {
            window.hide();
            return;
          }
          if (window.isMinimized()) {
            window.restore();
          }
          window.show();
          window.focus();
        });
      }),
    );

  const showMainWindow = (): Promise<void> =>
    runPromise(
      Effect.gen(function* () {
        const main = yield* electronWindow.currentMainOrFirst;
        if (Option.isSome(main)) {
          yield* electronWindow.reveal(main.value);
        }
      }),
    );

  const isWindowVisible = (): Promise<boolean> =>
    runPromise(
      electronWindow.currentMainOrFirst.pipe(
        Effect.map(
          Option.match({
            onNone: () => false,
            onSome: (window) => window.isVisible(),
          }),
        ),
      ),
    );

  const actions: ElectronTray.ElectronTrayActions = {
    onShowOrFocus: showMainWindow,
    onToggle: toggleMainWindow,
    onNewChat: () => runPromise(desktopWindow.dispatchMenuAction("new-chat").pipe(Effect.asVoid)),
    onOpenProject: (projectName) =>
      runPromise(
        Effect.gen(function* () {
          const recent = yield* Ref.get(recentProjectsRef);
          yield* Ref.set(recentProjectsRef, ElectronTray.pushRecentProject(recent, projectName));
          yield* desktopWindow.dispatchMenuAction(`open-project:${projectName}`);
        }),
      ),
    onQuit: () =>
      runPromise(
        Effect.gen(function* () {
          yield* Ref.set(state.quitting, true);
          yield* electronApp.quit;
        }),
      ),
    isWindowVisible,
  };

  const configure = Effect.gen(function* () {
    yield* electronTray.create(actions);
    yield* logTrayInfo("system tray created", { platform: process.platform });
  }).pipe(Effect.withSpan("desktop.tray.configure"));

  const pushStatus: DesktopTrayShape["pushStatus"] = Effect.fn("desktop.tray.pushStatus")(
    function* (status, projectName, recentProjects) {
      if (recentProjects !== undefined) {
        yield* Ref.set(recentProjectsRef, recentProjects);
        yield* electronTray.setRecentProjects(recentProjects);
      }
      yield* electronTray.setStatus(status, projectName);
    },
  );

  return DesktopTray.of({ configure, pushStatus });
});

export const layer = Layer.effect(DesktopTray, make);
