import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ClientSettings, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { WebPushSyncClientInput } from "@t3tools/contracts/webPush";
import { describe, expect, it } from "vite-plus/test";

import { createWebPushSync } from "./webPushSync";

const ONE = EnvironmentId.make("one");
const TWO = EnvironmentId.make("two");

/** Two servers, each with its own key, and a browser that can subscribe to both. */
function setup(initial: Partial<ClientSettings> = {}) {
  const sent: Array<{ environmentId: EnvironmentId; input: WebPushSyncClientInput }> = [];
  const expired = new Set<string>();
  const subscriptions = new Map<EnvironmentId, PushSubscription>();
  let settings: ClientSettings = {
    ...DEFAULT_CLIENT_SETTINGS,
    followedThreadKeys: [threadKey({ environmentId: TWO, threadId: ThreadId.make("b") })],
    ...initial,
  };
  let created = 0;
  let generation = 1;
  const push = createWebPushSync({
    targets: () => [ONE, TWO].map((environmentId) => ({ environmentId, generation })),
    settings: () => settings,
    canSubscribe: () => true,
    clientId: () => "client",
    labels: async () => ({ completed: "c", failed: "f", approval: "a", input: "i" }),
    actionLabels: async () => undefined,
    publicKey: async (environmentId) => (environmentId === ONE ? "AQID" : "BAUG"),
    pushManager: async (environmentId) => ({
      getSubscription: async () => subscriptions.get(environmentId) ?? null,
      subscribe: async (options) => {
        const key = Buffer.from(options!.applicationServerKey as string, "base64url");
        const endpoint = `https://push.example/${environmentId}/${(created += 1)}`;
        const subscription = {
          endpoint,
          options: { applicationServerKey: Uint8Array.from(key).buffer, userVisibleOnly: true },
          toJSON: () => ({ endpoint, keys: { p256dh: "p256dh", auth: "auth" } }),
          unsubscribe: async () => subscriptions.delete(environmentId),
        } as unknown as PushSubscription;
        subscriptions.set(environmentId, subscription);
        return subscription;
      },
    }),
    send: async (environmentId, input) => {
      sent.push({ environmentId, input });
      if (input.subscription === null) return { status: "unsubscribed" };
      return { status: expired.has(input.subscription.endpoint) ? "expired" : "subscribed" };
    },
  });
  return {
    push,
    expired,
    change: (patch: Partial<ClientSettings>) => {
      settings = { ...settings, ...patch };
      return push.sync();
    },
    reconnect: () => {
      generation += 1;
      return push.sync();
    },
    take: (environmentId: EnvironmentId) =>
      sent
        .splice(0)
        .filter((entry) => entry.environmentId === environmentId)
        .map((entry) => entry.input),
  };
}

describe("createWebPushSync", () => {
  it("gives every server its own subscription and only its own follows", async () => {
    const app = setup({ pushNotificationsEnabled: true, notificationScope: "followed" });
    await app.push.sync();
    expect(app.push.isActive(ONE) && app.push.isActive(TWO)).toBe(true);
    const [two] = app.take(TWO);
    expect(two).toMatchObject({ clientId: "client", scope: "followed", followedThreadIds: ["b"] });
    expect(two!.subscription?.endpoint).toContain("/two/");

    // An unrelated settings change sends nothing.
    await app.change({ wordWrap: false });
    expect(app.take(TWO)).toEqual([]);

    await app.change({ pushNotificationsEnabled: false });
    expect(app.take(TWO)).toMatchObject([{ subscription: null, followedThreadIds: ["b"] }]);
    expect(app.push.isAnyActive()).toBe(false);
  });

  it("replaces a subscription the push service dropped, and keeps the follows", async () => {
    const app = setup({ pushNotificationsEnabled: true });
    await app.push.sync();
    const first = app.take(TWO)[0]!.subscription!.endpoint;
    app.expired.add(first);
    await app.reconnect();
    const [again, renewed] = app.take(TWO);
    expect(again!.subscription?.endpoint).toBe(first);
    expect(renewed!.subscription?.endpoint).not.toBe(first);
    expect(renewed!.followedThreadIds).toEqual(["b"]);
    expect(app.push.isActive(TWO)).toBe(true);
  });

  it("tells a server nothing until this client changes something", async () => {
    const app = setup();
    await app.push.sync();
    expect(app.take(ONE)).toEqual([]);
    await app.change({ notificationScope: "followed" });
    expect(app.take(ONE)).toMatchObject([{ scope: "followed", subscription: null }]);
    await app.change({ notificationScope: "all" });
    expect(app.take(ONE)).toMatchObject([{ scope: "all" }]);
  });
});
