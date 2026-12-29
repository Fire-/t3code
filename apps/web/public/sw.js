// Receives Android shares and pushes, and handles notification taps. It never caches the app and
// never answers a GET. To remove a bad copy remotely, see docs/operations/06_service-worker.md.
// The database is read by src/sharing/shareInbox.ts; keep the names and shape in step.
self.importScripts("/notification-art.js");

const DB_NAME = "t3code-share-inbox";
const STORE = "shares";
const MAX_SHARES = 10;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

self.addEventListener("install", (event) => {
  self.skipWaiting();
  // Where supported, GETs skip worker startup, so page loads cost nothing extra.
  if (typeof event.addRoutes === "function") {
    event.waitUntil(
      Promise.resolve()
        .then(() => event.addRoutes({ condition: { requestMethod: "get" }, source: "network" }))
        .catch(() => undefined),
    );
  }
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "POST") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || url.pathname !== "/share") return;
  event.respondWith(receiveShare(event.request));
});

async function receiveShare(request) {
  let target = "/share?error=unreadable";
  try {
    const form = await request.formData();
    const field = (name) => {
      const value = form.get(name);
      return typeof value === "string" ? value : "";
    };
    const share = {
      id: crypto.randomUUID(),
      createdAt: Date.now(),
      title: field("title"),
      text: field("text"),
      url: field("url"),
      // A form with no file picked still sends one nameless empty file. A named empty file is kept
      // so the page can say why it was skipped.
      files: form
        .getAll("files")
        .filter((value) => typeof value !== "string" && (value.size > 0 || value.name !== "")),
    };
    target = "/share?error=storage";
    await saveShare(share);
    target = `/share?id=${share.id}`;
  } catch (error) {
    console.error("Could not receive the share", error);
  }
  return Response.redirect(new URL(target, self.location.origin).href, 303);
}

function openInbox() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result
        .createObjectStore(STORE, { keyPath: "id" })
        .createIndex("createdAt", "createdAt");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore(use) {
  const db = await openInbox();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE, "readwrite");
      const request = use(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request?.result);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

function saveShare(share) {
  return withStore((store) => {
    store.put(share);
    let kept = 0;
    store.index("createdAt").openCursor(null, "prev").onsuccess = (event) => {
      const cursor = event.target.result;
      if (cursor === null) return;
      kept += 1;
      if (kept > MAX_SHARES || share.createdAt - cursor.value.createdAt > MAX_AGE_MS) {
        cursor.delete();
      }
      cursor.continue();
    };
  });
}

// Present once the installed app has opened here. It has no createdAt, so the share index skips it.
const INSTALLED_APP = "installed-app";

// A Client does not expose its display mode, so each page reports its own.
self.addEventListener("message", (event) => {
  if (event.data?.type !== "t3:app-window") return;
  event.waitUntil(recordAppWindow(event.source.id, event.data.state));
});

async function recordAppWindow(windowId, state) {
  const open = new Set((await appPages()).map((client) => client.id));
  await withStore((store) => {
    if (state === "uninstalled") {
      store.delete(INSTALLED_APP);
      return;
    }
    store.get(INSTALLED_APP).onsuccess = (event) => {
      const app = event.target.result;
      if (app === undefined && state !== "app") return;
      const others = (app?.windowIds ?? []).filter((id) => id !== windowId && open.has(id));
      const windowIds = state === "app" ? [...others, windowId] : others;
      store.put({ id: INSTALLED_APP, windowIds });
    };
  });
}

// The server sends what to show: a title, a body, what to draw and which buttons. The page
// alerts by itself while it is visible.
self.addEventListener("push", (event) => {
  const payload = event.data?.json();
  if (payload) event.waitUntil(showPush(payload));
});

async function showPush({ title, body, tag, path, art, quick }) {
  const pages = await appPages();
  if (pages.some((client) => client.visibilityState === "visible")) return;
  // A drawing that fails must not cost the notification.
  const images = await self.t3NotificationArt.render(art ?? {}).catch((error) => {
    console.error("Could not draw the notification art", error);
    return { icon: "/icon-192x192.png" };
  });
  await self.registration.showNotification(title, {
    body,
    tag,
    // A thread's next alert replaces its last one, and should sound again.
    renotify: true,
    ...images,
    // Browsers without action buttons, or without text boxes in them, ignore what they lack.
    ...(quick ? { actions: quick.actions.map(({ done: _done, ...action }) => action) } : {}),
    data: { path, push: true, ...(quick ? { quick } : {}) },
  });
}
async function appPages() {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  // Popped-out threads are about:blank windows with no router of their own.
  return windows.filter((client) => client.url.startsWith(`${self.location.origin}/`));
}

self.addEventListener("notificationclick", (event) => {
  const { id, path, quick } = event.notification.data ?? {};
  const url = new URL(path ?? "/", self.location.origin);
  const action = quick?.actions.find((candidate) => candidate.action === event.action);
  // A press on a button replaces the notification below, which also ends its spinner.
  if (action === undefined || url.origin !== self.location.origin) event.notification.close();
  if (url.origin !== self.location.origin) return;
  event.waitUntil(
    action === undefined
      ? openPath(url, id)
      : runAction(event.notification, quick, action, event.reply, url),
  );
});

// The server's route and header, from packages/contracts/src/webPush.ts.
const ACTION_PATH = "/api/notification-actions";
const ACTION_HEADER = "x-t3-notification-action";
const ACTION_TIMEOUT_MS = 8_000;

async function runAction(notification, quick, { action, done }, reply, url) {
  const text = action === "reply" ? (reply ?? "").trim() : "";
  // No text box on this platform, or an empty one: write the reply in the app.
  if (action === "reply" && text === "") {
    notification.close();
    await openThread(url, null);
    return;
  }
  const sent = await postAction({
    action,
    threadId: quick.threadId,
    ...(quick.requestId ? { requestId: quick.requestId } : {}),
    ...(action === "reply"
      ? {
          text,
          ...(quick.followUpBehavior ? { followUpBehavior: quick.followUpBehavior } : {}),
        }
      : {}),
  });
  const excerpt = Array.from(text.replace(/\s+/g, " ")).slice(0, 100).join("");
  const say = (label) => label.replace("{text}", () => excerpt);
  if (sent) {
    await replaceNotification(notification, say(done));
    return;
  }
  // Keeps the typed words in sight while the app opens, or when it cannot.
  await replaceNotification(
    notification,
    action === "reply" && quick.notSent ? say(quick.notSent) : notification.body,
  );
  await openThread(url, action === "reply" ? text : undefined);
}

async function postAction(body) {
  try {
    const response = await fetch(ACTION_PATH, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", [ACTION_HEADER]: "1" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ACTION_TIMEOUT_MS),
    });
    return response.ok;
  } catch (error) {
    console.error("Could not send the notification action", error);
    return false;
  }
}

/** Same thread and place, without sound or buttons. */
function replaceNotification(notification, body) {
  return self.registration.showNotification(notification.title, {
    body,
    tag: notification.tag,
    silent: true,
    ...(notification.icon ? { icon: notification.icon } : {}),
    ...(notification.badge ? { badge: notification.badge } : {}),
    data: { path: notification.data.path, push: true },
  });
}

/**
 * Opens the thread with the composer focused. A `text` of a string is put in the composer,
 * null only focuses it, and undefined leaves it alone.
 */
async function openThread(url, text) {
  if (text !== undefined) {
    // The page reads this once it shows the thread, however long that takes.
    await saveComposerRequest(url.pathname, text).catch((error) => {
      console.error("Could not keep the reply for the composer", error);
    });
  }
  // A browser may refuse a window this long after the press. The notification stays.
  await openPath(url).catch((error) => {
    console.error("Could not open the thread", error);
  });
}

function saveComposerRequest(path, text) {
  const id = `composer:${path}`;
  return withStore((store) => {
    store.get(id).onsuccess = (event) => {
      const waiting = event.target.result?.text;
      // A second failed reply adds to the first rather than replacing it.
      store.put({ id, text: [waiting, text].filter(Boolean).join("\n") || null });
    };
  });
}
async function openPath(url, notificationId) {
  const [pages, app] = await Promise.all([
    appPages(),
    withStore((store) => store.get(INSTALLED_APP)).catch(() => undefined),
  ]);
  const appWindows = pages.filter((client) => app?.windowIds.includes(client.id));
  // Chrome on Android opens this URL in the installed app. Elsewhere it would be one more tab.
  const canLaunchApp = app !== undefined && /Android.*Chrome\//.test(self.navigator.userAgent);
  const candidates = appWindows.length > 0 || canLaunchApp ? appWindows : pages;
  const open = candidates.find((client) => client.focused) ?? candidates[0];
  if (open === undefined) {
    // Chrome on Android never settles this when it opens the installed app, and an unfinished event
    // keeps a newer worker from taking over.
    await Promise.race([
      self.clients.openWindow(url.href),
      new Promise((resolve) => setTimeout(resolve, 10_000)),
    ]);
    return;
  }
  // The page routes itself, so an unsent draft survives.
  const message = { type: "t3:navigate", path: url.pathname + url.search, notificationId };
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker Client takes no origin
  open.postMessage(message);
  await open.focus();
}
