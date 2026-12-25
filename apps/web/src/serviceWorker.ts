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

/** Tells the worker whether this window is the installed app, which a notification tap prefers. */
function reportAppWindow(): void {
  const appWindow = window.matchMedia(
    "(display-mode: standalone), (display-mode: minimal-ui), (display-mode: window-controls-overlay)",
  );
  const send = async (state: "app" | "tab" | "uninstalled") => {
    const { active } = await navigator.serviceWorker.ready;
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a ServiceWorker takes no origin
    active?.postMessage({ type: "t3:app-window", state });
  };
  const report = () => {
    // Fullscreen hides the window's own mode, and a browser tab can enter it too.
    if (window.matchMedia("(display-mode: fullscreen)").matches) return;
    void send(appWindow.matches ? "app" : "tab");
  };
  report();
  appWindow.addEventListener("change", report);
  // A worker that has just replaced an older one may have missed the first report.
  navigator.serviceWorker.addEventListener("controllerchange", report);
  // Chrome offers to install only while the app is not installed.
  window.addEventListener("beforeinstallprompt", () => void send("uninstalled"));
}

/** Installs public/sw.js, which receives Android shares, pushes and notification taps and caches nothing. */
export function startServiceWorker(router: AnyRouter): void {
  if (isElectron || !window.isSecureContext || !("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("message", (event) => {
    handleNotificationTap(event.data, {
      // Without a user activation, Chrome's back skips every entry before a pushed one and leaves
      // the app. Back on a phone's thread opens the thread list, so no page is lost by replacing.
      replace: window.matchMedia("(max-width: 767px)").matches,
      navigate: (path, { replace }) =>
        replace ? router.history.replace(path) : router.history.push(path),
    });
  });
  if (isTurnedOff()) return;
  registerServiceWorker().then(setNotificationWorker, () => undefined);
  reportAppWindow();
}
