import { create } from "zustand";

import { newCommandId } from "../lib/utils";

export type NotificationType = "success" | "error" | "warning" | "info";

export const DEFAULT_NOTIFICATION_DURATION_MS = 5_000;
export const NOTIFICATION_HISTORY_LIMIT = 50;
export const NOTIFICATION_DISMISS_MS = 200;

export interface NotificationInput {
  readonly type: NotificationType;
  readonly title: string;
  readonly description?: string;
  /** Auto-dismiss delay in ms. Defaults to 5s; `null` keeps the toast until dismissed. */
  readonly durationMs?: number | null;
}

export interface Notification {
  readonly id: string;
  readonly type: NotificationType;
  readonly title: string;
  readonly description?: string;
  /** Auto-dismiss delay in ms. */
  readonly durationMs: number | null;
  /** ISO 8601 creation timestamp. */
  readonly createdAt: string;
  /** True while the toast is still rendered; false once its exit animation runs. */
  readonly visible: boolean;
}

export interface NotificationStoreState {
  readonly notifications: readonly Notification[];
  readonly history: readonly Notification[];
  readonly historyPanelOpen: boolean;
  addNotification: (input: NotificationInput) => Notification;
  dismissNotification: (id: string) => void;
  removeNotification: (id: string) => void;
  clearHistory: () => void;
  setHistoryPanelOpen: (open: boolean) => void;
}

function normalizeDuration(durationMs: number | null | undefined): number | null {
  if (durationMs === null) {
    return null;
  }
  if (durationMs === undefined) {
    return DEFAULT_NOTIFICATION_DURATION_MS;
  }
  return durationMs;
}

function appendToHistory(history: readonly Notification[], notification: Notification) {
  const next = [...history, notification];
  return next.length > NOTIFICATION_HISTORY_LIMIT
    ? next.slice(next.length - NOTIFICATION_HISTORY_LIMIT)
    : next;
}

export const notificationStore = create<NotificationStoreState>()((setBase, get) => {
  const set = setBase;

  return {
    notifications: [],
    history: [],
    historyPanelOpen: false,
    addNotification: (input) => {
      const notification: Notification = {
        id: newCommandId(),
        type: input.type,
        title: input.title,
        ...(input.description !== undefined ? { description: input.description } : {}),
        durationMs: normalizeDuration(input.durationMs),
        createdAt: new Date().toISOString(),
        visible: true,
      };
      set((state) => ({
        notifications: [...state.notifications, notification],
        history: appendToHistory(state.history, notification),
      }));
      return notification;
    },
    dismissNotification: (id) => {
      set((state) => ({
        notifications: state.notifications.map((notification) =>
          notification.id === id && notification.visible
            ? { ...notification, visible: false }
            : notification,
        ),
      }));
      // Mark the notification as exiting first, then drop it once the exit
      // animation has played out.
      const timeoutMs = NOTIFICATION_DISMISS_MS;
      setTimeout(() => {
        get().removeNotification(id);
      }, timeoutMs);
    },
    removeNotification: (id) => {
      set((state) => ({
        notifications: state.notifications.filter((notification) => notification.id !== id),
      }));
    },
    clearHistory: () => {
      set({ history: [] });
    },
    setHistoryPanelOpen: (open) => {
      set({ historyPanelOpen: open });
    },
  };
});

export const useNotificationStore = notificationStore;
