import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { beforeEach, vi } from "vitest";

class MockTray {
  static instances: MockTray[] = [];
  listeners: Record<string, Function[]> = {};
  image: any = null;
  toolTip = "";
  contextMenu: any = null;
  isDestroyed = false;

  constructor(image: any) {
    this.image = image;
    MockTray.instances.push(this);
  }

  setImage(image: any) {
    this.image = image;
  }

  setToolTip(toolTip: string) {
    this.toolTip = toolTip;
  }

  setContextMenu(menu: any) {
    this.contextMenu = menu;
  }

  on(event: string, listener: Function) {
    if (!this.listeners[event]) {
      this.listeners[event] = [];
    }
    this.listeners[event].push(listener);
  }

  emit(event: string, ...args: any[]) {
    const list = this.listeners[event] || [];
    for (const listener of list) {
      listener(...args);
    }
  }

  popUpContextMenu = vi.fn();
  destroy = vi.fn(() => {
    this.isDestroyed = true;
  });
}

const buildFromTemplateMock = vi.fn((template) => ({
  template,
  popup: vi.fn(),
}));

const createFromDataURLMock = vi.fn((dataUrl: string) => ({
  dataUrl,
}));

const quitMock = vi.fn();

vi.mock("electron", () => ({
  Tray: MockTray,
  Menu: {
    buildFromTemplate: buildFromTemplateMock,
  },
  nativeImage: {
    createFromDataURL: createFromDataURLMock,
  },
  app: {
    quit: quitMock,
  },
}));

import * as ElectronTray from "./ElectronTray.ts";

function createMockWindow(visible = true, minimized = false) {
  let isVis = visible;
  let isMin = minimized;
  return {
    isVisible: vi.fn(() => isVis),
    isMinimized: vi.fn(() => isMin),
    hide: vi.fn(() => {
      isVis = false;
    }),
    show: vi.fn(() => {
      isVis = true;
    }),
    restore: vi.fn(() => {
      isMin = false;
    }),
    focus: vi.fn(),
  };
}

describe("ElectronTray", () => {
  beforeEach(() => {
    MockTray.instances = [];
    buildFromTemplateMock.mockClear();
    createFromDataURLMock.mockClear();
    quitMock.mockClear();
  });

  it.effect("creates tray manager via Effect service layer", () =>
    Effect.gen(function* () {
      const electronTray = yield* ElectronTray.ElectronTray;
      const win = createMockWindow();

      const manager = yield* electronTray.createTray({
        getWindow: () => win as any,
        initialStatus: "connected",
        initialProjectName: "demo-project",
      });

      assert.equal(manager.getStatus(), "connected");
      assert.equal(manager.getActiveProject(), "demo-project");
      assert.equal(manager.getToolTip(), "T3 Code - Connected (demo-project)");
      assert.equal(MockTray.instances.length, 1);
    }).pipe(Effect.provide(ElectronTray.layer)),
  );

  it("updates tooltip and icon when status changes", () => {
    const win = createMockWindow();
    const manager = new ElectronTray.TrayManager({
      getWindow: () => win as any,
      initialStatus: "connected",
      initialProjectName: "my-app",
    });

    assert.equal(manager.getToolTip(), "T3 Code - Connected (my-app)");
    assert.isTrue(createFromDataURLMock.mock.calls[0]?.[0].includes("22c55e"));

    manager.setStatus("reconnecting");
    assert.equal(manager.getToolTip(), "T3 Code - Reconnecting (my-app)");
    assert.isTrue(createFromDataURLMock.mock.calls[1]?.[0].includes("eab308"));

    manager.setStatus("disconnected");
    assert.equal(manager.getToolTip(), "T3 Code - Disconnected (my-app)");
    assert.isTrue(createFromDataURLMock.mock.calls[2]?.[0].includes("ef4444"));
  });

  it("updates active project and tooltip format without project", () => {
    const win = createMockWindow();
    const manager = new ElectronTray.TrayManager({
      getWindow: () => win as any,
      initialStatus: "connected",
    });

    assert.equal(manager.getToolTip(), "T3 Code - Connected");

    manager.setActiveProject("project-alpha");
    assert.equal(manager.getToolTip(), "T3 Code - Connected (project-alpha)");

    manager.setActiveProject(null);
    assert.equal(manager.getToolTip(), "T3 Code - Connected");
  });

  it("builds context menu with all required items and caps recent projects at 5", () => {
    const win = createMockWindow();
    const manager = new ElectronTray.TrayManager({
      getWindow: () => win as any,
      initialRecentProjects: [
        { name: "p1" },
        { name: "p2" },
        { name: "p3" },
        { name: "p4" },
        { name: "p5" },
        { name: "p6" },
      ],
    });

    const menu = manager.buildMenu() as any;
    const items = menu.template;

    assert.equal(items.length, 5);
    assert.equal(items[0].label, "Show/Hide Window");
    assert.equal(items[1].label, "New Chat");
    assert.equal(items[2].label, "Open Recent Project");
    assert.equal(items[3].type, "separator");
    assert.equal(items[4].label, "Quit");

    const recentSubmenu = items[2].submenu;
    assert.equal(recentSubmenu.length, 5);
    assert.equal(recentSubmenu[0].label, "p1");
    assert.equal(recentSubmenu[4].label, "p5");
  });

  it("handles platform-specific click behavior (macOS vs Windows/Linux)", () => {
    const winMac = createMockWindow(true);
    const managerMac = new ElectronTray.TrayManager({
      getWindow: () => winMac as any,
      platform: "darwin",
    });

    const trayMac = MockTray.instances[MockTray.instances.length - 1];
    assert.isDefined(trayMac);

    trayMac?.emit("click");
    assert.equal(winMac.hide.mock.calls.length, 1);

    trayMac?.emit("click");
    assert.equal(winMac.show.mock.calls.length, 1);

    const winWin = createMockWindow(false);
    const managerWin = new ElectronTray.TrayManager({
      getWindow: () => winWin as any,
      platform: "win32",
    });

    const trayWin = MockTray.instances[MockTray.instances.length - 1];
    assert.isDefined(trayWin);

    trayWin?.emit("click");
    assert.equal(winWin.show.mock.calls.length, 1);
  });

  it("triggers callbacks for context menu actions and quits properly", () => {
    const win = createMockWindow(false);
    const onNewChat = vi.fn();
    const onOpenProject = vi.fn();
    const onQuit = vi.fn();

    const manager = new ElectronTray.TrayManager({
      getWindow: () => win as any,
      onNewChat,
      onOpenProject,
      onQuit,
      initialRecentProjects: [{ name: "proj-1" }],
    });

    const menu = manager.buildMenu() as any;
    const items = menu.template;

    items[0].click();
    assert.equal(win.show.mock.calls.length, 1);

    items[1].click();
    assert.equal(onNewChat.mock.calls.length, 1);

    items[2].submenu[0].click();
    assert.equal(onOpenProject.mock.calls.length, 1);
    assert.deepEqual(onOpenProject.mock.calls[0]?.[0], { name: "proj-1" });

    items[4].click();
    assert.equal(onQuit.mock.calls.length, 1);

    const tray = MockTray.instances[MockTray.instances.length - 1];
    assert.isTrue(tray?.isDestroyed);
  });
});