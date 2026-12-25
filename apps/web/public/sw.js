// Receives Android shares and pushes, and handles notification taps. It never caches the app and
// never answers a GET. To remove a bad copy remotely, see docs/operations/06_service-worker.md.
// The database is read by src/sharing/shareInbox.ts; keep the names and shape in step.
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

async function saveShare(share) {
  const db = await openInbox();
  try {
    await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE, "readwrite");
      const store = transaction.objectStore(STORE);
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
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

// The server sends only a thread title and its status. The page alerts by itself while it is visible.
self.addEventListener("push", (event) => {
  const payload = event.data?.json();
  if (payload) event.waitUntil(showPush(payload));
});

async function showPush({ title, body, tag, path }) {
  const pages = await appPages();
  if (pages.some((client) => client.visibilityState === "visible")) return;
  await self.registration.showNotification(title, {
    body,
    tag,
    // A thread's next alert replaces its last one, and should sound again.
    renotify: true,
    icon: "/icon-192x192.png",
    data: { path, push: true },
  });
}

async function appPages() {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  // Popped-out threads are about:blank windows with no router of their own.
  return windows.filter((client) => client.url.startsWith(`${self.location.origin}/`));
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { id, path } = event.notification.data ?? {};
  const url = new URL(path ?? "/", self.location.origin);
  if (url.origin !== self.location.origin) return;
  event.waitUntil(openPath(url, id));
});

async function openPath(url, notificationId) {
  const pages = await appPages();
  const open = pages.find((client) => client.focused) ?? pages[0];
  if (open === undefined) {
    await self.clients.openWindow(url.href);
    return;
  }
  // The page routes itself, so an unsent draft survives.
  const message = { type: "t3:navigate", path: url.pathname + url.search, notificationId };
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker Client takes no origin
  open.postMessage(message);
  await open.focus();
}
