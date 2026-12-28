// Known-good replacement for a broken sw.js: copy it over sw.js in the served web folder. Browsers
// fetch sw.js around the running worker, so this installs even when the old worker breaks pages.
self.addEventListener("install", () => {
  self.skipWaiting();
});

// With no fetch handler, taking over already stops the old worker. Pages must not be reloaded from
// here: T3 Code registers sw.js on every load, so that would never end.
self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim().then(() => self.registration.unregister()));
});
