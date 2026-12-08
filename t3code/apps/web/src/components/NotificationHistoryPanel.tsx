import { BellIcon, Trash2Icon, XIcon } from "lucide-react";
import { useEffect } from "react";

import { cn } from "~/lib/utils";
import { useNotificationStore, type NotificationType } from "~/stores/notificationStore";

const HISTORY_DOT_CLASS_BY_TYPE: Record<NotificationType, string> = {
  success: "bg-success",
  error: "bg-destructive",
  warning: "bg-warning",
  info: "bg-info",
};

function formatHistoryTimestamp(isoTimestamp: string): string {
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) {
    return isoTimestamp;
  }
  return date.toLocaleTimeString();
}

/** Sidebar history panel showing the last 50 notifications with timestamps. */
export function NotificationHistoryPanel() {
  const history = useNotificationStore((state) => state.history);
  const open = useNotificationStore((state) => state.historyPanelOpen);
  const clearHistory = useNotificationStore((state) => state.clearHistory);
  const setHistoryPanelOpen = useNotificationStore((state) => state.setHistoryPanelOpen);

  useEffect(() => {
    if (!open) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setHistoryPanelOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, setHistoryPanelOpen]);

  if (!open) {
    return null;
  }

  return (
    <div
      className="absolute inset-x-2 bottom-full z-50 mb-2 flex max-h-96 flex-col overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-lg"
      role="dialog"
      aria-label="Notification history"
    >
      <div className="flex items-center justify-between border-b px-3 py-2">
        <span className="flex items-center gap-1.5 text-xs font-medium">
          <BellIcon className="size-3.5" aria-hidden />
          Notifications
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={clearHistory}
            aria-label="Clear notification history"
          >
            <Trash2Icon className="size-3.5" aria-hidden />
          </button>
          <button
            type="button"
            className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() => setHistoryPanelOpen(false)}
            aria-label="Close notification history"
          >
            <XIcon className="size-3.5" aria-hidden />
          </button>
        </div>
      </div>
      <div className="flex flex-col overflow-y-auto">
        {history.length === 0 ? (
          <p className="px-3 py-4 text-xs text-muted-foreground">No notifications yet.</p>
        ) : (
          history.toReversed().map((notification) => (
            <div
              key={notification.id}
              className="flex items-start gap-2 border-b px-3 py-2 last:border-b-0"
            >
              <span
                className={cn(
                  "mt-1.5 size-1.5 shrink-0 rounded-full",
                  HISTORY_DOT_CLASS_BY_TYPE[notification.type],
                )}
                aria-hidden
              />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="truncate text-xs font-medium">{notification.title}</span>
                {notification.description !== undefined ? (
                  <span className="truncate text-xs text-muted-foreground">
                    {notification.description}
                  </span>
                ) : null}
                <span className="text-[10px] text-muted-foreground/70">
                  {formatHistoryTimestamp(notification.createdAt)}
                </span>
              </span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
