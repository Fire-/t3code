import { afterEach, expect, it, vi } from "vite-plus/test";

import {
  handleNotificationTap,
  setNotificationWorker,
  showSystemNotification,
} from "./systemNotification";

interface Shown {
  readonly tag: string;
  readonly data: { readonly id: string; readonly path: string };
  readonly close: () => void;
}

function fakeWorker() {
  let shown: Shown[] = [];
  setNotificationWorker({
    active: {},
    showNotification: async (_title: string, options: Pick<Shown, "tag" | "data">) => {
      const notification: Shown = {
        tag: options.tag,
        data: options.data,
        close: () => {
          shown = shown.filter((other) => other !== notification);
        },
      };
      shown = [...shown.filter((other) => other.tag !== options.tag), notification];
    },
    getNotifications: async ({ tag }: { readonly tag: string }) =>
      shown.filter((notification) => notification.tag === tag),
  } as unknown as ServiceWorkerRegistration);
  return () => shown;
}

const show = (onClick: Parameters<typeof showSystemNotification>[0]["onClick"]) =>
  showSystemNotification({
    title: "Thread completed",
    body: "Fix the build",
    tag: "thread-1",
    path: () => "/env/thread-1",
    onClick,
  });

afterEach(() => setNotificationWorker(null));

it("closing a replaced worker notification leaves its replacement on screen", async () => {
  const shown = fakeWorker();
  const first = show(() => {});
  const second = show(() => {});
  first?.close();
  await vi.waitFor(() => expect(shown()).toHaveLength(1));
  const [replacement] = shown();

  second?.close();
  await vi.waitFor(() => expect(shown()).toEqual([]));
  expect(replacement?.tag).toBe("thread-1");
});

it("a tap runs the page's own action, or opens the path when the page no longer has it", async () => {
  const shown = fakeWorker();
  const onClick = vi.fn();
  const tap = { replace: true, navigate: vi.fn() };
  show(onClick);
  await vi.waitFor(() => expect(shown()).toHaveLength(1));
  const { id, path } = shown()[0]!.data;

  handleNotificationTap({ type: "t3:navigate", path, notificationId: id }, tap);
  expect(onClick).toHaveBeenCalledExactlyOnceWith({ replace: true });
  expect(tap.navigate).not.toHaveBeenCalled();

  handleNotificationTap({ type: "t3:navigate", path, notificationId: "reloaded" }, tap);
  expect(tap.navigate).toHaveBeenCalledExactlyOnceWith("/env/thread-1", tap);
});
