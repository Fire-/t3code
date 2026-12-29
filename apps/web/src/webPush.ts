import {
  type AtomCommandResult,
  runAtomCommand,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, msg } from "gt-react";

import { environmentCatalog } from "./connection/catalog";
import { getLocalStorageItem, setLocalStorageItem } from "./hooks/useLocalStorage";
import {
  ensureClientSettingsHydrated,
  getClientSettings,
  isClientSettingsHydrated,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
  updateClientSettings,
} from "./hooks/useSettings";
import { randomUUID } from "./lib/utils";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { registerServiceWorker, serviceWorkerSupported } from "./serviceWorker";
import { primaryEnvironmentIdAtom } from "./state/primaryEnvironment";
import { environmentServerConfigsAtom, serverEnvironment } from "./state/server";
import { environmentSession, sessionHasScope } from "./state/session";
import { createWebPushSync } from "./webPushSync";

const CLIENT_ID_KEY = "t3code:notification-client-id";
let clientId: string | null = null;

/** Names this browser profile or install to servers, which keep its follows under it. */
function notificationClientId(): string {
  if (clientId !== null) return clientId;
  try {
    clientId = getLocalStorageItem(CLIENT_ID_KEY, Schema.String);
  } catch {
    // An unreadable id is replaced below.
  }
  if (clientId === null) {
    clientId = randomUUID();
    try {
      setLocalStorageItem(CLIENT_ID_KEY, clientId, Schema.String);
    } catch {
      // Without storage the id lasts as long as this page, like the settings it names.
    }
  }
  return clientId;
}

export const webPushSupported = (): boolean =>
  serviceWorkerSupported() && "PushManager" in window && typeof Notification !== "undefined";

const targetsAtom = Atom.make((get) => {
  const configs = get(environmentServerConfigsAtom);
  return [...get(environmentCatalog.catalogValueAtom).entries.keys()].flatMap((environmentId) => {
    const generation = Option.match(
      AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))),
      {
        onNone: () => null,
        onSome: (connection) => (connection.phase === "connected" ? connection.generation : null),
      },
    );
    return generation !== null &&
      configs.get(environmentId)?.environment.capabilities.webPush === true &&
      sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationOperateScope,
      )
      ? [{ environmentId, generation }]
      : [];
  });
}).pipe(Atom.withLabel("web-push-targets"));

/** Rejects when the command fails, which `createWebPushSync` reports. */
async function run<A>(command: Promise<AtomCommandResult<A, unknown>>): Promise<A> {
  const result = await command;
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}

/** Pushing needs an active worker, which a registration made just now does not have yet. */
async function activated(registration: ServiceWorkerRegistration): Promise<void> {
  const worker = registration.active ? null : (registration.waiting ?? registration.installing);
  if (worker === null) return;
  await new Promise<void>((resolve) => {
    worker.addEventListener("statechange", () => {
      if (worker.state === "activated" || worker.state === "redundant") resolve();
    });
  });
}

const webPush = createWebPushSync({
  targets: () => (isClientSettingsHydrated() ? appAtomRegistry.get(targetsAtom) : []),
  settings: getClientSettings,
  canSubscribe: () => webPushSupported() && Notification.permission === "granted",
  clientId: notificationClientId,
  labels: async () => {
    const m = await getMessages();
    return {
      completed: m(msg("Thread completed")),
      failed: m(msg("Thread failed")),
      approval: m(msg("Approval needed")),
      input: m(msg("Input needed")),
    };
  },
  actionLabels: async (environmentId) => {
    // The worker sends presses with this origin's cookie, so only its server can take them.
    if (environmentId !== appAtomRegistry.get(primaryEnvironmentIdAtom)) return undefined;
    const m = await getMessages();
    // The worker puts the start of the reply here.
    const text = "{text}";
    return {
      reply: m(msg({ context: "verb, button on a notification" })`Reply`),
      replyPlaceholder: m(msg("Type a reply")),
      approve: m(msg({ context: "verb, response to an approval request" })`Approve`),
      deny: m(msg({ context: "verb, response to an approval request" })`Deny`),
      sent: m(msg`Sent: ${{ text }}`),
      notSent: m(msg`Not sent: ${{ text }}`),
      approved: m(msg({ context: "notification after approving a request" })`Approved`),
      denied: m(msg({ context: "notification after denying a request" })`Denied`),
    };
  },
  publicKey: async (environmentId) => {
    const { publicKey } = await run(
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.webPushPublicKey,
        { environmentId, input: {} },
        { reportFailure: false },
      ),
    );
    return publicKey;
  },
  // The worker the page already uses serves the primary environment. Any other environment gets
  // the same worker under a scope no page is in.
  pushManager: async (environmentId) => {
    const registration = await registerServiceWorker(
      environmentId === appAtomRegistry.get(primaryEnvironmentIdAtom)
        ? undefined
        : `/push/${encodeURIComponent(environmentId)}/`,
    );
    await activated(registration);
    return registration.pushManager;
  },
  send: (environmentId, input) =>
    run(
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.webPushSyncClient,
        { environmentId, input },
        { reportFailure: false },
      ),
    ),
});

export const isWebPushActive = webPush.isActive;

async function unsubscribeAll(): Promise<void> {
  if (!webPushSupported()) return;
  for (const registration of await navigator.serviceWorker.getRegistrations()) {
    await (await registration.pushManager.getSubscription())?.unsubscribe();
  }
}

/** Asks for permission, so call it from a click. Leaves the setting off unless a server can push. */
export async function enableWebPush(): Promise<"on" | "denied" | "failed"> {
  const permission = await settlePromise(() => Notification.requestPermission());
  if (permission._tag === "Failure" || permission.value !== "granted") return "denied";
  await ensureClientSettingsHydrated();
  await updateClientSettings({ pushNotificationsEnabled: true });
  await webPush.sync();
  if (webPush.isAnyActive()) return "on";
  await disableWebPush();
  return "failed";
}

export async function disableWebPush(): Promise<void> {
  await updateClientSettings({ pushNotificationsEnabled: false });
  await webPush.sync();
  // Servers that are offline now find the subscription gone on their next push, and drop it.
  await settlePromise(unsubscribeAll);
}

/** Opening the app answers whatever its pushes said, as it does for the page's own notifications. */
async function closeShownPushes(): Promise<void> {
  if (document.visibilityState !== "visible") return;
  for (const registration of await navigator.serviceWorker.getRegistrations()) {
    for (const notification of await registration.getNotifications()) {
      if (notification.data?.push === true) notification.close();
    }
  }
}

export function startWebPush(): () => void {
  const sync = () => void webPush.sync();
  const stops = [
    appAtomRegistry.subscribe(targetsAtom, sync),
    subscribeClientSettings(sync),
    subscribeClientSettingsHydration(sync),
  ];
  if (serviceWorkerSupported()) {
    const onVisible = () => void settlePromise(closeShownPushes);
    document.addEventListener("visibilitychange", onVisible);
    stops.push(() => document.removeEventListener("visibilitychange", onVisible));
    onVisible();
  }
  sync();
  return () => {
    for (const stop of stops) stop();
  };
}
