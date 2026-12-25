// oxlint-disable-next-line effecttsgo/node-builtin-import -- loads the worker file the browser is served.
import * as NodeFS from "node:fs";

import { describe, expect, it, vi } from "vite-plus/test";

const source = NodeFS.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");

interface FakeClient {
  readonly url: string;
  readonly visibilityState: "visible" | "hidden";
  readonly focused?: boolean;
  readonly postMessage?: (message: unknown) => void;
  readonly focus?: () => Promise<void>;
}

/** Runs sw.js against a fake worker scope, and dispatches the events a browser would. */
function startWorker(windows: ReadonlyArray<FakeClient>) {
  const listeners = new Map<string, (event: unknown) => void>();
  const showNotification = vi.fn(async (_title: string, _options: NotificationOptions) => {});
  const openWindow = vi.fn(async (_url: string) => {});
  const scope = {
    location: new URL("https://t3.example/sw.js"),
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      listeners.set(type, listener),
    clients: { matchAll: async () => windows, openWindow },
    registration: { showNotification },
  };
  new Function("self", source)(scope);
  const dispatch = async (type: string, event: object) => {
    let work: Promise<unknown> = Promise.resolve();
    listeners.get(type)!({ ...event, waitUntil: (promise: Promise<unknown>) => (work = promise) });
    await work;
  };
  return { dispatch, showNotification, openWindow };
}

const payload = {
  title: "Approval needed",
  body: "Fix the login form",
  tag: "/environment/thread-a",
  path: "/environment/thread-a",
};
const push = { data: { json: () => payload } };
const page = (visibilityState: FakeClient["visibilityState"]) => ({
  url: "https://t3.example/environment/thread-b",
  visibilityState,
  postMessage: vi.fn(),
  focus: vi.fn(async () => {}),
});

describe("sw.js", () => {
  it.each([
    ["no window is open", [], 1],
    ["every window is hidden", [page("hidden"), page("hidden")], 1],
    ["one window is visible", [page("hidden"), page("visible")], 0],
  ] as const)("shows %s pushes when expected", async (_name, windows, shown) => {
    const worker = startWorker(windows);
    await worker.dispatch("push", push);
    expect(worker.showNotification).toHaveBeenCalledTimes(shown);
  });

  it("opens the pushed thread, in the open window when there is one", async () => {
    const closed = startWorker([]);
    await closed.dispatch("push", push);
    const [title, options] = closed.showNotification.mock.calls[0]!;
    expect([title, options.body]).toEqual([payload.title, payload.body]);
    const notification = { close: vi.fn(), data: options.data };
    await closed.dispatch("notificationclick", { notification });
    expect(notification.close).toHaveBeenCalled();
    expect(closed.openWindow).toHaveBeenCalledWith("https://t3.example/environment/thread-a");

    const open = page("hidden");
    const running = startWorker([open]);
    await running.dispatch("notificationclick", { notification });
    expect(open.postMessage).toHaveBeenCalledWith({
      type: "t3:navigate",
      path: payload.path,
      notificationId: undefined,
    });
    expect(open.focus).toHaveBeenCalled();
    expect(running.openWindow).not.toHaveBeenCalled();
  });
});
