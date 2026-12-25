import type { AnyRouter } from "@tanstack/react-router";

import { isElectron } from "./env";
import { handleNotificationTap, setNotificationWorker } from "./systemNotification";

/** Set by public/sw-reset.html, which works even when the app does not load. */
const SERVICE_WORKER_OFF_KEY = "t3code:service-worker-off";

function isTurnedOff(): boolean {
  try {
    return localStorage.getItem(SERVICE_WORKER_OFF_KEY) !== null;
  } catch {
    return false;
  }
}

export const serviceWorkerSupported = (): boolean =>
  // Electron serves the app from a file-backed shell that has no worker scope.
  !isElectron && window.isSecureContext && "serviceWorker" in navigator && !isTurnedOff();

export const registerServiceWorker = (scope = "/"): Promise<ServiceWorkerRegistration> =>
  // Bypassing the HTTP cache lets a deploy replace the worker on the next page load.
  navigator.serviceWorker.register("/sw.js", { scope, updateViaCache: "none" });

/** Installs public/sw.js, which receives Android shares, pushes and notification taps and caches nothing. */
export function startServiceWorker(router: AnyRouter): void {
  if (isElectron || !window.isSecureContext || !("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("message", (event) => {
    handleNotificationTap(event.data, (path) => router.history.push(path));
  });
  if (isTurnedOff()) return;
  registerServiceWorker().then(setNotificationWorker, () => undefined);
}
