import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import { webPushClientState } from "@t3tools/client-runtime/state/thread-follows";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ClientSettings } from "@t3tools/contracts/settings";
import type {
  WebPushActionLabels,
  WebPushLabels,
  WebPushSubscription,
  WebPushSyncClientInput,
  WebPushSyncClientResult,
} from "@t3tools/contracts/webPush";

/** A connected server that sends pushes. The generation changes when the connection is made again. */
export interface WebPushTarget {
  readonly environmentId: EnvironmentId;
  readonly generation: number;
}

/** What the sync needs from the browser and the servers. Its promises reject on failure. */
interface WebPushHost {
  readonly targets: () => ReadonlyArray<WebPushTarget>;
  readonly settings: () => ClientSettings;
  readonly canSubscribe: () => boolean;
  readonly clientId: () => string;
  readonly labels: () => Promise<WebPushLabels>;
  /** Undefined for a server whose pushes the worker could not answer. */
  readonly actionLabels: (environmentId: EnvironmentId) => Promise<WebPushActionLabels | undefined>;
  readonly publicKey: (environmentId: EnvironmentId) => Promise<string>;
  /** Each environment needs its own: a registration holds one subscription, tied to one key. */
  readonly pushManager: (
    environmentId: EnvironmentId,
  ) => Promise<Pick<PushManager, "getSubscription" | "subscribe">>;
  readonly send: (
    environmentId: EnvironmentId,
    input: WebPushSyncClientInput,
  ) => Promise<WebPushSyncClientResult>;
}

const toBase64Url = (bytes: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

function toWire(subscription: PushSubscription): WebPushSubscription {
  const { p256dh = "", auth = "" } = subscription.toJSON().keys ?? {};
  return { endpoint: subscription.endpoint, p256dh, auth };
}

/** Keeps each connected server told what this client follows and where to push. */
export function createWebPushSync(host: WebPushHost) {
  const active = new Set<EnvironmentId>();
  const sent = new Map<EnvironmentId, string>();
  // Settings change often, and a server's key does not while a connection lasts.
  const publicKeys = new Map<EnvironmentId, { generation: number; publicKey: string }>();

  const readPublicKey = async ({ environmentId, generation }: WebPushTarget) => {
    const known = publicKeys.get(environmentId);
    if (known?.generation === generation) return known.publicKey;
    const publicKey = await host.publicKey(environmentId);
    publicKeys.set(environmentId, { generation, publicKey });
    return publicKey;
  };

  const subscribe = async (target: WebPushTarget): Promise<PushSubscription> => {
    const publicKey = await readPublicKey(target);
    const pushManager = await host.pushManager(target.environmentId);
    const existing = await pushManager.getSubscription();
    const existingKey = existing?.options.applicationServerKey;
    if (existing && existingKey && toBase64Url(existingKey) === publicKey) return existing;
    await existing?.unsubscribe();
    return pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
  };

  const syncTarget = async (target: WebPushTarget, renewed = false): Promise<void> => {
    const { environmentId, generation } = target;
    const settings = host.settings();
    let subscription: PushSubscription | null = null;
    if (settings.pushNotificationsEnabled && host.canSubscribe()) {
      try {
        subscription = await subscribe(target);
      } catch (error) {
        // The server still gets the follows, and the next change tries again.
        console.warn("Could not subscribe to push notifications", {
          environmentId,
          ...safeErrorLogAttributes(error),
        });
      }
    }
    const state = webPushClientState(settings, environmentId);
    // A client that never changed anything is not worth a record on the server.
    if (
      subscription === null &&
      state.scope === "all" &&
      state.followedThreadIds.length === 0 &&
      !sent.has(environmentId)
    ) {
      return;
    }
    const actionLabels = await host.actionLabels(environmentId);
    const input = {
      ...state,
      clientId: host.clientId(),
      labels: await host.labels(),
      ...(actionLabels === undefined ? {} : { actionLabels }),
      followUpBehavior: settings.followUpBehavior,
      messagePreview: settings.notificationMessagePreview,
      subscription: subscription === null ? null : toWire(subscription),
    };
    const fingerprint = JSON.stringify([generation, input]);
    if (sent.get(environmentId) === fingerprint) return;
    try {
      const { status } = await host.send(environmentId, input);
      if (status === "expired" && subscription !== null && !renewed) {
        await subscription.unsubscribe();
        return await syncTarget(target, true);
      }
      sent.set(environmentId, fingerprint);
      if (status === "subscribed") active.add(environmentId);
      else active.delete(environmentId);
    } catch (error) {
      active.delete(environmentId);
      console.warn("Could not sync notification settings", {
        environmentId,
        ...safeErrorLogAttributes(error),
      });
    }
  };

  let running: Promise<void> | null = null;
  let changed = false;
  return {
    /** Runs one pass at a time, and again for changes that arrive during it. */
    sync: (): Promise<void> => {
      changed = true;
      running ??= (async () => {
        while (changed) {
          changed = false;
          await Promise.all(host.targets().map((target) => syncTarget(target)));
        }
      })().finally(() => {
        running = null;
      });
      return running;
    },
    /** Whether the environment's server alerts this browser while no T3 Code window is visible. */
    isActive: (environmentId: EnvironmentId) => active.has(environmentId),
    isAnyActive: () => active.size > 0,
  };
}
