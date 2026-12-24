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

/** Installs public/sw.js, which receives Android shares and notification taps and caches nothing. */
export function startServiceWorker(router: AnyRouter): void {
  // Electron serves the app from a file-backed shell that has no worker scope.
  if (isElectron || !window.isSecureContext || !("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("message", (event) => {
    handleNotificationTap(event.data, (path) => router.history.push(path));
  });
  if (isTurnedOff()) return;
  // Bypassing the HTTP cache lets a deploy replace the worker on the next page load.
  navigator.serviceWorker
    .register("/sw.js", { updateViaCache: "none" })
    .then(setNotificationWorker, () => undefined);
}
