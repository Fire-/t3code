# Service worker recovery

The web app installs one small service worker, [`sw.js`](../../apps/web/public/sw.js). It receives Android shares, push notifications and notification taps and buttons. It caches nothing and answers only `POST /share`, so a page load never depends on it. Browsers check for a new `sw.js` on each page load, and a new one takes over at once.

With push on, a browser connected to several environments registers the same `sw.js` once more for each environment that does not serve the page, under `/push/<environment id>/`. A registration holds one push subscription, and each server signs with its own key. Every step below covers these registrations too.

If a release ships a bad worker, use whichever of these you can reach.

## From the affected phone or browser

1. Open `/sw-reset.html` on the T3 Code address, such as `https://t3.example.com/sw-reset.html`. An installed Android app and Chrome share this setting, so Chrome is fine.
2. Tap **Turn off**, then close every T3 Code window.
3. Open T3 Code again.

This keeps the pairing, drafts and waiting shares. The worker stays off in that browser, so sharing into T3 Code and push notifications stop working and Android shows no notifications, until you tap **Turn on** on the same page.

If that page does not load, the worker is breaking page loads. Use the server fix below.

## From the server, for every browser

Copy the removal script over the worker in the web folder the server serves:

```sh
cp <web folder>/sw-remove.js <web folder>/sw.js
```

No restart is needed. Each browser removes its worker the next time it opens T3 Code; if a page was already broken, reload it once more. This works even when the old worker breaks page loads, because browsers fetch `sw.js` without asking the running worker.

The next web build restores the normal `sw.js`, so fix the worker before deploying again.

## Last resort on Android

In Chrome, open the site's settings and choose **Delete data**. This also removes the pairing, drafts and waiting shares.
