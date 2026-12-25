import { randomUUID } from "./lib/utils";

export interface SystemNotification {
  readonly close: () => void;
}

interface TapOptions {
  /** The page it opens takes the current history entry's place. */
  readonly replace: boolean;
}

interface SystemNotificationInput {
  readonly title: string;
  readonly body: string;
  readonly tag: string;
  /** Where a tap goes when the page that showed the notification is gone. */
  readonly path: () => string;
  readonly requireInteraction?: boolean;
  /** A tap on a worker notification says how to navigate. */
  readonly onClick: (options?: TapOptions) => void;
  /** Only the page's own notifications report this; a service worker's do not. */
  readonly onClose?: () => void;
}

let workerRegistration: ServiceWorkerRegistration | null = null;
// Taps on worker notifications arrive as messages, so the page keeps what each one opens.
const tapHandlers = new Map<string, SystemNotificationInput["onClick"]>();

export function setNotificationWorker(registration: ServiceWorkerRegistration | null): void {
  workerRegistration = registration;
}

/**
 * Chrome on Android rejects `new Notification()`, so an active service worker shows it instead.
 * Null means the browser refused. The caller checks permission.
 */
export function showSystemNotification(input: SystemNotificationInput): SystemNotification | null {
  const { title, body, tag, requireInteraction = false } = input;
  const options = { body, tag, requireInteraction, silent: true };
  if (workerRegistration?.active) return showWithWorker(workerRegistration, input, options);
  try {
    const notification = new Notification(title, options);
    notification.addEventListener("click", () => input.onClick());
    if (input.onClose) notification.addEventListener("close", input.onClose);
    return { close: () => notification.close() };
  } catch {
    // Some browsers expose Notification but reject desktop presentation.
    return null;
  }
}

function showWithWorker(
  registration: ServiceWorkerRegistration,
  input: SystemNotificationInput,
  options: NotificationOptions,
): SystemNotification {
  const id = randomUUID();
  tapHandlers.set(id, input.onClick);
  const shown = registration
    .showNotification(input.title, {
      ...options,
      icon: "/icon-192x192.png",
      data: { id, path: input.path() },
    })
    .catch(() => {
      tapHandlers.delete(id);
    });
  const close = async () => {
    await shown;
    tapHandlers.delete(id);
    // A replacement can carry the same tag, so match the id before closing.
    for (const notification of await registration.getNotifications({ tag: input.tag })) {
      if (notification.data?.id === id) notification.close();
    }
  };
  return { close: () => void close().catch(() => undefined) };
}

/** Handles the worker's message for a tapped notification. */
export function handleNotificationTap(
  message: unknown,
  tap: TapOptions & { readonly navigate: (path: string, options: TapOptions) => void },
): void {
  if (typeof message !== "object" || message === null) return;
  const { type, path, notificationId } = message as Record<string, unknown>;
  if (type !== "t3:navigate" || typeof path !== "string") return;
  const onClick = typeof notificationId === "string" ? tapHandlers.get(notificationId) : undefined;
  if (onClick) onClick({ replace: tap.replace });
  // Another window showed it, or this page was reloaded since.
  else if (path.startsWith("/") && !path.startsWith("//")) tap.navigate(path, tap);
}
