import { CircleAlertIcon, CircleCheckIcon, InfoIcon } from "lucide-react";
import { useEffect } from "react";

import { cn } from "~/lib/utils";
import {
  notificationStore,
  useNotificationStore,
  type Notification,
  type NotificationInput,
  type NotificationType,
} from "~/stores/notificationStore";

const NOTIFICATION_ICON_BY_TYPE: Record<NotificationType, typeof CircleCheckIcon> = {
  success: CircleCheckIcon,
  error: CircleAlertIcon,
  warning: CircleAlertIcon,
  info: InfoIcon,
};

const NOTIFICATION_TYPE_CLASS_BY_TYPE: Record<NotificationType, string> = {
  success: "border-success/32 [&>svg]:text-success",
  error: "border-destructive/32 [&>svg]:text-destructive",
  warning: "border-warning/32 [&>svg]:text-warning",
  info: "border-info/32 [&>svg]:text-info",
};

function NotificationToastCard({ notification }: { notification: Notification }) {
  const dismissNotification = useNotificationStore((state) => state.dismissNotification);
  const Icon = NOTIFICATION_ICON_BY_TYPE[notification.type];

  useEffect(() => {
    if (notification.durationMs === null || notification.durationMs === undefined) {
      return;
    }
    if (!notification.visible) {
      return;
    }
    const timeout = setTimeout(() => {
      dismissNotification(notification.id);
    }, notification.durationMs);
    return () => clearTimeout(timeout);
  }, [dismissNotification, notification.durationMs, notification.id, notification.visible]);

  return (
    <button
      type="button"
      data-slot="notification-toast"
      data-notification-type={notification.type}
      data-visible={notification.visible ? "true" : "false"}
      className={cn(
        "notification-toast-card pointer-events-auto flex w-80 max-w-[calc(100vw-2rem)] items-start gap-2 rounded-xl border bg-popover px-3.5 py-3 text-left text-card-foreground shadow-md",
        NOTIFICATION_TYPE_CLASS_BY_TYPE[notification.type],
        !notification.visible && "notification-toast-card-exiting",
      )}
      onClick={() => dismissNotification(notification.id)}
    >
      <Icon className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-sm font-medium">{notification.title}</span>
        {notification.description !== undefined ? (
          <span className="text-xs text-muted-foreground">{notification.description}</span>
        ) : null}
      </span>
    </button>
  );
}

/**
 * Fixed top-right stack of notification toasts. Notifications enter by sliding
 * in from the right and exit by fading out; the stack lays itself out with flex
 * so entries never overlap.
 */
export function NotificationToastViewport() {
  const notifications = useNotificationStore((state) => state.notifications);

  if (notifications.length === 0) {
    return null;
  }

  return (
    <div
      className="pointer-events-none fixed top-3 right-3 z-[100] flex flex-col items-end gap-2"
      role="region"
      aria-label="Notifications"
      aria-live="polite"
    >
      {notifications.map((notification) => (
        <NotificationToastCard key={notification.id} notification={notification} />
      ))}
    </div>
  );
}

export function addNotification(input: NotificationInput) {
  return notificationStore.getState().addNotification(input);
}
