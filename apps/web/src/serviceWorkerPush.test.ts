// oxlint-disable-next-line effecttsgo/node-builtin-import -- loads the worker file the browser is served.
import * as NodeFS from "node:fs";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const source = NodeFS.readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");

const ANDROID = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/159.0.0.0 Mobile";
const DESKTOP = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/159.0.0.0";

interface FakeClient {
  readonly id?: string;
  readonly url: string;
  readonly visibilityState: "visible" | "hidden";
  readonly focused?: boolean;
  readonly postMessage?: (message: unknown) => void;
  readonly focus?: () => Promise<void>;
}

/** As much of IndexedDB as sw.js uses to remember the installed app. */
function fakeIndexedDb() {
  const records = new Map<string, { readonly id: string }>();
  const later = (run: () => void) => void Promise.resolve().then(run);
  const store = {
    get: (id: string) => {
      const request = { result: records.get(id), onsuccess: (_event: unknown) => {} };
      later(() => request.onsuccess({ target: request }));
      return request;
    },
    put: (record: { readonly id: string }) => records.set(record.id, record),
    delete: (id: string) => records.delete(id),
  };
  const database = {
    close: () => {},
    transaction: () => {
      const transaction = { objectStore: () => store, oncomplete: () => {} };
      later(() => later(() => transaction.oncomplete()));
      return transaction;
    },
  };
  return {
    records,
    open: () => {
      const request = { result: database, onsuccess: () => {} };
      later(() => request.onsuccess());
      return request;
    },
  };
}
/** Runs sw.js against a fake worker scope, and dispatches the events a browser would. */
function startWorker(windows: ReadonlyArray<FakeClient>, userAgent = DESKTOP) {
  const listeners = new Map<string, (event: unknown) => void>();
  const showNotification = vi.fn(async (_title: string, _options: NotificationOptions) => {});
  const openWindow = vi.fn(async (_url: string) => {});
  const scope = {
    location: new URL("https://t3.example/sw.js"),
    addEventListener: (type: string, listener: (event: unknown) => void) =>
      listeners.set(type, listener),
    clients: { matchAll: async () => windows, openWindow },
    registration: { showNotification },
    navigator: { userAgent },
    // The drawing has its own test; here it only has to hand something back.
    importScripts: () => {},
    t3NotificationArt: { render: async () => ({ badge: "data:badge", icon: "data:icon" }) },
  };
  const database = fakeIndexedDb();
  new Function("self", "indexedDB", source)(scope, database);
  const dispatch = async (type: string, event: object) => {
    let work: Promise<unknown> = Promise.resolve();
    listeners.get(type)!({ ...event, waitUntil: (promise: Promise<unknown>) => (work = promise) });
    await work;
  };
  return { dispatch, showNotification, openWindow, records: database.records };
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

  it.each([
    { name: "prefers an open app window", device: ANDROID, app: "open", opens: "app" },
    { name: "launches a closed app on Android", device: ANDROID, app: "closed", opens: "launch" },
    { name: "keeps to the tab on a computer", device: DESKTOP, app: "closed", opens: "tab" },
    { name: "keeps to the tab after uninstalling", device: ANDROID, app: "gone", opens: "tab" },
  ])("with the app installed, a tap $name", async ({ device, app, opens }) => {
    const tab = { ...page("hidden"), id: "tab", focused: true };
    const appWindow = { ...page("hidden"), id: "app" };
    const windows = [tab, appWindow];
    const worker = startWorker(windows, device);
    const report = (source: FakeClient, state: string) =>
      worker.dispatch("message", { source, data: { type: "t3:app-window", state } });
    await report(appWindow, "app");
    await report(tab, app === "gone" ? "uninstalled" : "tab");
    if (app !== "open") windows.pop();

    const notification = { close: vi.fn(), data: { path: payload.path } };
    await worker.dispatch("notificationclick", { notification });
    expect({
      app: appWindow.postMessage.mock.calls.length,
      tab: tab.postMessage.mock.calls.length,
      launch: worker.openWindow.mock.calls.length,
    }).toEqual({ app: 0, tab: 0, launch: 0, [opens]: 1 });
  });
});

const quickPayload = {
  ...payload,
  title: "Input needed · Fix the login form",
  body: "Which database?",
  quick: {
    threadId: "thread-child",
    requestId: "request-1",
    notSent: "Not sent: {text}",
    actions: [
      {
        action: "reply",
        title: "Reply",
        type: "text",
        placeholder: "Type a reply",
        done: "Sent: {text}",
      },
    ],
  },
};

/** Shows the push, then presses the reply button with what was typed. */
async function pressReply(reply: string | undefined, status = 200) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status }));
  vi.stubGlobal("fetch", fetch);
  const worker = startWorker([]);
  await worker.dispatch("push", { data: { json: () => quickPayload } });
  const [title, options] = worker.showNotification.mock.calls[0]!;
  const notification = {
    title,
    body: options.body,
    tag: options.tag,
    data: options.data,
    close: vi.fn(),
  };
  await worker.dispatch("notificationclick", { notification, action: "reply", reply });
  return { ...worker, fetch, notification, shown: worker.showNotification.mock.calls };
}

describe("sw.js notification reply", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends the typed text in the background and says so", async () => {
    const { fetch, shown, openWindow } = await pressReply("Use SQLite");
    expect(shown[0]![1]).toMatchObject({
      actions: [{ action: "reply", title: "Reply", type: "text", placeholder: "Type a reply" }],
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect([url, init.method, init.credentials]).toEqual([
      "/api/notification-actions",
      "POST",
      "same-origin",
    ]);
    expect(init.headers).toMatchObject({ "x-t3-notification-action": "1" });
    expect(JSON.parse(init.body as string)).toEqual({
      action: "reply",
      threadId: "thread-child",
      requestId: "request-1",
      text: "Use SQLite",
    });
    expect(shown[1]).toEqual([
      quickPayload.title,
      {
        body: "Sent: Use SQLite",
        tag: payload.tag,
        silent: true,
        data: { path: payload.path, push: true },
      },
    ]);
    expect(openWindow).not.toHaveBeenCalled();
  });

  it("opens the thread with the draft when the send fails", async () => {
    const { shown, openWindow, records } = await pressReply("Use SQLite", 409);
    expect(shown[1]![1].body).toBe("Not sent: Use SQLite");
    expect(openWindow).toHaveBeenCalledWith("https://t3.example/environment/thread-a");
    expect(records.get(`composer:${payload.path}`)).toEqual({
      id: `composer:${payload.path}`,
      text: "Use SQLite",
    });
  });

  it("opens the thread to write in when the browser gave no text", async () => {
    const { fetch, shown, openWindow, records, notification } = await pressReply(undefined);
    expect(fetch).not.toHaveBeenCalled();
    expect(notification.close).toHaveBeenCalled();
    expect(shown).toHaveLength(1);
    expect(openWindow).toHaveBeenCalledWith("https://t3.example/environment/thread-a");
    expect(records.get(`composer:${payload.path}`)).toEqual({
      id: `composer:${payload.path}`,
      text: null,
    });
  });
});
