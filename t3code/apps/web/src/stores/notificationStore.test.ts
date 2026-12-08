import { assert, describe, it } from "vitest";

import {
  DEFAULT_NOTIFICATION_DURATION_MS,
  NOTIFICATION_DISMISS_MS,
  NOTIFICATION_HISTORY_LIMIT,
  notificationStore,
} from "./notificationStore";

function resetStore() {
  notificationStore.setState({
    notifications: [],
    history: [],
    historyPanelOpen: false,
  });
}

describe("notificationStore.addNotification", () => {
  it("creates a visible toast with default 5s duration", () => {
    resetStore();
    const notification = notificationStore.getState().addNotification({
      type: "success",
      title: "Pushed",
    });

    assert.equal(notification.type, "success");
    assert.equal(notification.durationMs, DEFAULT_NOTIFICATION_DURATION_MS);
    assert.equal(notification.visible, true);
    assert.ok(!Number.isNaN(Date.parse(notification.createdAt)));

    const state = notificationStore.getState();
    assert.deepEqual(
      state.notifications.map((entry) => entry.id),
      [notification.id],
    );
    assert.deepEqual(
      state.history.map((entry) => entry.id),
      [notification.id],
    );
  });

  it("honors a configurable duration and keeps persistent toasts", () => {
    resetStore();
    const shortLived = notificationStore.getState().addNotification({
      type: "info",
      title: "Session expiring",
      durationMs: 1_000,
    });
    const persistent = notificationStore.getState().addNotification({
      type: "error",
      title: "Build failed",
      durationMs: null,
    });

    assert.equal(shortLived.durationMs, 1_000);
    assert.equal(persistent.durationMs, null);
  });

  it("stacks multiple notifications without dropping any", () => {
    resetStore();
    for (const type of ["info", "success", "warning", "error"] as const) {
      notificationStore.getState().addNotification({ type, title: type });
    }

    assert.equal(notificationStore.getState().notifications.length, 4);
    assert.equal(notificationStore.getState().history.length, 4);
  });
});

describe("notificationStore history", () => {
  it("caps history at the last 50 notifications", () => {
    resetStore();
    for (let index = 0; index < NOTIFICATION_HISTORY_LIMIT + 10; index += 1) {
      notificationStore.getState().addNotification({ type: "info", title: `n${index}` });
    }

    const { history } = notificationStore.getState();
    assert.equal(history.length, NOTIFICATION_HISTORY_LIMIT);
    assert.equal(history[0]?.title, "n10");
    assert.equal(history.at(-1)?.title, `n${NOTIFICATION_HISTORY_LIMIT + 9}`);
  });

  it("clears history without touching live toasts", () => {
    resetStore();
    notificationStore.getState().addNotification({ type: "info", title: "live" });
    notificationStore.getState().addNotification({ type: "info", title: "more" });
    notificationStore.getState().clearHistory();

    const state = notificationStore.getState();
    assert.equal(state.history.length, 0);
    assert.equal(state.notifications.length, 2);
  });
});

describe("notificationStore dismissal", () => {
  it("marks a toast exiting on dismiss and removes it after the exit window", async () => {
    resetStore();
    const notification = notificationStore.getState().addNotification({
      type: "warning",
      title: "Deprecated",
    });

    notificationStore.getState().dismissNotification(notification.id);
    assert.equal(notificationStore.getState().notifications[0]?.visible, false);

    await new Promise((resolve) => setTimeout(resolve, NOTIFICATION_DISMISS_MS + 50));
    assert.equal(notificationStore.getState().notifications.length, 0);
    assert.equal(notificationStore.getState().history.length, 1);
  });

  it("keeps the history entry when a toast is force-removed", () => {
    resetStore();
    const notification = notificationStore.getState().addNotification({
      type: "info",
      title: "Removed",
    });
    notificationStore.getState().removeNotification(notification.id);

    const state = notificationStore.getState();
    assert.equal(state.notifications.length, 0);
    assert.equal(state.history.length, 1);
  });
});
