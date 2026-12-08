import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { beforeEach, vi, type Mock } from "vitest";

const { buildFromTemplateMock, createFromBufferMock, trayInstances, FakeTray } = vi.hoisted(() => {
  const trayInstances: Array<{
    on: ReturnType<typeof vi.fn>;
    setImage: ReturnType<typeof vi.fn>;
    setToolTip: ReturnType<typeof vi.fn>;
    setContextMenu: ReturnType<typeof vi.fn>;
    removeAllListeners: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    popUpContextMenu: ReturnType<typeof vi.fn>;
  }> = [];

  class FakeTray {
    readonly on = vi.fn();
    readonly setImage = vi.fn();
    readonly setToolTip = vi.fn();
    readonly setContextMenu = vi.fn();
    readonly removeAllListeners = vi.fn();
    readonly destroy = vi.fn();
    readonly popUpContextMenu = vi.fn();

    constructor(_image: unknown) {
      trayInstances.push(this);
    }
  }

  return {
    FakeTray,
    trayInstances,
    buildFromTemplateMock: vi.fn((template: unknown) => ({ template })),
    createFromBufferMock: vi.fn((buffer: unknown) => ({ buffer })),
  };
});

vi.mock("electron", () => ({
  Tray: FakeTray,
  Menu: { buildFromTemplate: buildFromTemplateMock },
  nativeImage: { createFromBuffer: createFromBufferMock },
}));

import * as ElectronTray from "./ElectronTray.ts";

function lastMenuTemplate(
  calls: ReadonlyArray<ReadonlyArray<[unknown]>>,
): Array<Record<string, unknown>> {
  const template = calls[calls.length - 1]?.[0] as Array<Record<string, unknown>> | undefined;
  return template ?? [];
}

const flushMicrotasks = (): Effect.Effect<void> =>
  Effect.promise(() => Promise.resolve()).pipe(Effect.asVoid);

interface MockActions extends ElectronTray.ElectronTrayActions {
  readonly onShowOrFocus: Mock<() => Promise<void>>;
  readonly onToggle: Mock<() => Promise<void>>;
  readonly onNewChat: Mock<() => Promise<void>>;
  readonly onOpenProject: Mock<(projectName: string) => Promise<void>>;
  readonly onQuit: Mock<() => Promise<void>>;
  readonly isWindowVisible: Mock<() => Promise<boolean>>;
}

function makeActions(): MockActions {
  return {
    onShowOrFocus: vi.fn((): Promise<void> => Promise.resolve()),
    onToggle: vi.fn((): Promise<void> => Promise.resolve()),
    onNewChat: vi.fn((): Promise<void> => Promise.resolve()),
    onOpenProject: vi.fn((): Promise<void> => Promise.resolve()),
    onQuit: vi.fn((): Promise<void> => Promise.resolve()),
    isWindowVisible: vi.fn((): Promise<boolean> => Promise.resolve(false)),
  };
}

function invokeClick(item: { readonly click?: (...args: never[]) => void } | undefined): void {
  item?.click?.({} as never, {} as never, {} as never);
}

describe("ElectronTray pure helpers", () => {
  it.effect("maps connection status to tones and colors", () =>
    Effect.sync(() => {
      assert.equal(ElectronTray.resolveTrayStatusTone("connected"), "connected");
      assert.equal(ElectronTray.resolveTrayStatusTone("reconnecting"), "reconnecting");
      assert.equal(ElectronTray.resolveTrayStatusTone("connecting"), "reconnecting");
      assert.equal(ElectronTray.resolveTrayStatusTone("error"), "reconnecting");
      assert.equal(ElectronTray.resolveTrayStatusTone("disconnected"), "disconnected");
      assert.equal(ElectronTray.resolveTrayStatusTone("offline"), "disconnected");
      assert.equal(ElectronTray.resolveTrayStatusColor("connected"), "#22c55e");
      assert.equal(ElectronTray.resolveTrayStatusColor("error"), "#eab308");
      assert.equal(ElectronTray.resolveTrayStatusColor("offline"), "#ef4444");
    }),
  );

  it.effect("builds tooltips with connection status and project name", () =>
    Effect.sync(() => {
      assert.equal(ElectronTray.resolveTrayTooltip("connected", null), "Connected");
      assert.equal(ElectronTray.resolveTrayTooltip("connected", "  "), "Connected");
      assert.equal(ElectronTray.resolveTrayTooltip("connected", "t3code"), "Connected — t3code");
      assert.equal(ElectronTray.resolveTrayTooltip("offline", "t3code"), "Disconnected — t3code");
    }),
  );

  it.effect("dedupes and caps recent projects at five entries", () =>
    Effect.sync(() => {
      let recent: readonly string[] = [];
      for (const name of ["a", "b", "c", "d", "e", "f"]) {
        recent = ElectronTray.pushRecentProject(recent, name);
      }
      assert.deepEqual(recent, ["f", "e", "d", "c", "b"]);

      recent = ElectronTray.pushRecentProject(recent, "e");
      assert.deepEqual(recent, ["e", "f", "d", "c", "b"]);

      recent = ElectronTray.pushRecentProject(recent, "   ");
      assert.equal(recent.length, 5);
    }),
  );

  it.effect("toggles on macOS and shows on other platforms", () =>
    Effect.sync(() => {
      assert.equal(ElectronTray.resolveTrayClickBehavior({ platform: "darwin" }), "toggle");
      assert.equal(ElectronTray.resolveTrayClickBehavior({ platform: "win32" }), "showOrFocus");
      assert.equal(ElectronTray.resolveTrayClickBehavior({ platform: "linux" }), "showOrFocus");
    }),
  );

  it.effect("builds the full context menu template", () =>
    Effect.sync(() => {
      const template = ElectronTray.buildTrayContextMenuTemplate({
        windowVisible: true,
        recentProjects: ["alpha", "beta"],
        onShowOrFocus: () => Promise.resolve(),
        onToggle: () => Promise.resolve(),
        onNewChat: () => Promise.resolve(),
        onOpenProject: () => Promise.resolve(),
        onQuit: () => Promise.resolve(),
      });

      assert.equal(template[0]?.label, "Hide Window");
      assert.equal(template[1]?.label, "New Chat");
      assert.equal(template[3]?.label, "Open Recent Project");
      const submenu = (template[3]?.submenu ?? []) as Array<Record<string, unknown>>;
      assert.deepEqual(
        submenu.map((item) => item.label),
        ["alpha", "beta"],
      );
      assert.equal(template[5]?.label, "Quit");
    }),
  );

  it.effect("shows Show Window and disables recents when empty", () =>
    Effect.sync(() => {
      const template = ElectronTray.buildTrayContextMenuTemplate({
        windowVisible: false,
        recentProjects: [],
        onShowOrFocus: () => Promise.resolve(),
        onToggle: () => Promise.resolve(),
        onNewChat: () => Promise.resolve(),
        onOpenProject: () => Promise.resolve(),
        onQuit: () => Promise.resolve(),
      });

      assert.equal(template[0]?.label, "Show Window");
      assert.equal(template[3]?.label, "Open Recent Project");
      assert.equal(template[3]?.enabled, false);
    }),
  );

  it.effect("fires tray menu callbacks", () =>
    Effect.sync(() => {
      const onNewChat = vi.fn((): Promise<void> => Promise.resolve());
      const onQuit = vi.fn((): Promise<void> => Promise.resolve());
      const onOpenProject = vi.fn((): Promise<void> => Promise.resolve());
      const template = ElectronTray.buildTrayContextMenuTemplate({
        windowVisible: false,
        recentProjects: ["alpha"],
        onShowOrFocus: () => Promise.resolve(),
        onToggle: () => Promise.resolve(),
        onNewChat,
        onOpenProject,
        onQuit,
      });

      invokeClick(template[1]);
      const submenu = (template[3]?.submenu ?? []) as Array<Record<string, unknown>>;
      invokeClick(submenu[0] as { readonly click?: (...args: never[]) => void });
      invokeClick(template[5]);

      assert.equal(onNewChat.mock.calls.length, 1);
      assert.deepEqual(onOpenProject.mock.calls, [["alpha"]]);
      assert.equal(onQuit.mock.calls.length, 1);
    }),
  );

  it.effect("encodes the status dot as a 16×16 PNG", () =>
    Effect.sync(() => {
      const png = ElectronTray.encodeTrayIconPng("#22c55e");
      assert.deepEqual(
        Array.from(png.subarray(0, 8)),
        [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      );
      assert.equal(png.subarray(12, 16).toString("ascii"), "IHDR");
      assert.equal(png.readUInt32BE(16), ElectronTray.TRAY_ICON_SIZE);
      assert.equal(png.readUInt32BE(20), ElectronTray.TRAY_ICON_SIZE);
      assert.equal(png.subarray(png.length - 8, png.length - 4).toString("ascii"), "IEND");
    }),
  );
});

describe("ElectronTray service", () => {
  beforeEach(() => {
    trayInstances.length = 0;
    buildFromTemplateMock.mockClear();
    createFromBufferMock.mockClear();
  });

  it.effect("creates the tray with status icon, tooltip, menu, and click listener", () =>
    Effect.gen(function* () {
      const tray = yield* ElectronTray.ElectronTray;
      yield* tray.create(makeActions());
      yield* flushMicrotasks();

      assert.equal(trayInstances.length, 1);
      const instance = trayInstances[0]!;
      assert.isTrue(createFromBufferMock.mock.calls.length > 0);
      assert.deepEqual(instance.on.mock.calls[0], ["click", instance.on.mock.calls[0]?.[1]]);
      assert.isTrue(instance.setToolTip.mock.calls.length > 0);
      assert.isTrue(instance.setContextMenu.mock.calls.length > 0);

      const template = lastMenuTemplate(
        buildFromTemplateMock.mock.calls as unknown as ReadonlyArray<ReadonlyArray<[unknown]>>,
      );
      assert.deepEqual(
        template.map((item) => item.label),
        ["Show Window", "New Chat", undefined, "Open Recent Project", undefined, "Quit"],
      );
    }).pipe(Effect.provide(ElectronTray.layer)),
  );

  it.effect("runs the platform click behavior", () =>
    Effect.gen(function* () {
      const actions = makeActions();
      const tray = yield* ElectronTray.ElectronTray;
      yield* tray.create(actions);

      const instance = trayInstances[0]!;
      yield* flushMicrotasks();
      const listener = instance.on.mock.calls[0]?.[1] as (() => void) | undefined;
      listener?.();

      const behavior = ElectronTray.resolveTrayClickBehavior({ platform: process.platform });
      if (behavior === "toggle") {
        assert.equal(actions.onToggle.mock.calls.length, 1);
        assert.equal(actions.onShowOrFocus.mock.calls.length, 0);
      } else {
        assert.equal(actions.onShowOrFocus.mock.calls.length, 1);
        assert.equal(actions.onToggle.mock.calls.length, 0);
      }
    }).pipe(Effect.provide(ElectronTray.layer)),
  );

  it.effect("updates the icon and tooltip when status changes", () =>
    Effect.gen(function* () {
      const tray = yield* ElectronTray.ElectronTray;
      yield* tray.create(makeActions());

      const instance = trayInstances[0]!;
      yield* flushMicrotasks();
      yield* tray.setStatus("connected", "t3code");

      assert.deepEqual(instance.setToolTip.mock.calls.at(-1), ["Connected — t3code"]);
      assert.isTrue(instance.setImage.mock.calls.length > 0);
    }).pipe(Effect.provide(ElectronTray.layer)),
  );

  it.effect("rebuilds the context menu with recent projects", () =>
    Effect.gen(function* () {
      const tray = yield* ElectronTray.ElectronTray;
      yield* tray.create(makeActions());
      yield* flushMicrotasks();
      yield* tray.setRecentProjects(["alpha", "beta"]);

      const template = lastMenuTemplate(
        buildFromTemplateMock.mock.calls as unknown as ReadonlyArray<ReadonlyArray<[unknown]>>,
      );
      const submenu = (template.find((item) => item.label === "Open Recent Project")?.submenu ??
        []) as Array<Record<string, unknown>>;
      assert.deepEqual(
        submenu.map((item) => item.label),
        ["alpha", "beta"],
      );
    }).pipe(Effect.provide(ElectronTray.layer)),
  );

  it.effect("destroys the tray and removes listeners", () =>
    Effect.gen(function* () {
      const tray = yield* ElectronTray.ElectronTray;
      yield* tray.create(makeActions());
      yield* flushMicrotasks();
      yield* tray.destroy;

      const instance = trayInstances[0]!;
      assert.deepEqual(instance.removeAllListeners.mock.calls, [["click"]]);
      assert.deepEqual(instance.setContextMenu.mock.calls.at(-1), [null]);
      assert.equal(instance.destroy.mock.calls.length, 1);

      yield* tray.setStatus("connected", null);
      assert.equal(instance.setImage.mock.calls.length, 1);
    }).pipe(Effect.provide(ElectronTray.layer)),
  );
});
