import type { ProjectIconOverride } from "@t3tools/contracts/project";
import type { ThreadSymbol } from "@t3tools/contracts/threadSymbol";
import type { WebPushArt } from "@t3tools/contracts/webPush";

export interface NotificationImages {
  readonly badge: string;
  readonly icon: string;
}

/** What a thread notification is drawn from. */
export interface NotificationArtSource {
  readonly status: WebPushArt["status"];
  readonly symbol: ThreadSymbol | null | undefined;
  readonly projectIcon: ProjectIconOverride | null | undefined;
}

declare global {
  /** Set by public/notification-art.js. Without a status it draws no corner shape. */
  var t3NotificationArt:
    | { readonly render: (art: Partial<WebPushArt>) => Promise<NotificationImages> }
    | undefined;
}

let loading: Promise<void> | null = null;

/** The drawing is a script the service worker also runs, so it cannot be imported. */
function loadDrawing(): Promise<void> {
  if (globalThis.t3NotificationArt) return Promise.resolve();
  loading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "/notification-art.js";
    script.addEventListener("load", () => resolve());
    script.addEventListener("error", () => {
      loading = null;
      script.remove();
      reject(new Error("The notification drawing could not load."));
    });
    document.head.append(script);
  });
  return loading;
}

export async function drawNotificationImages(art: Partial<WebPushArt>) {
  await loadDrawing();
  return globalThis.t3NotificationArt!.render(art);
}

/** Resolves a thread's art as the server does for a push. */
export async function resolveNotificationArt(source: NotificationArtSource): Promise<WebPushArt> {
  // Only a chosen icon needs the Lucide set, which is large.
  if (!source.symbol && !source.projectIcon) return { status: source.status };
  const { notificationArt } = await import("@t3tools/shared/notificationArt");
  return notificationArt(source);
}
