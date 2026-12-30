# Notifications in the browser and desktop app

T3 Code can tell you when a thread finishes, fails, or needs your input or approval. Every choice here applies only to the browser, installed web app or desktop app you make it in.

## Choose which threads notify you

1. Choose **Follow on this device** from the thread's menu. On wider screens the bell in the thread's header does the same.
2. In **Settings → General → Notifications**, set **Notify for** to **Followed threads only**.

With **All threads**, the default, following a thread changes nothing yet. The choice covers sounds, toasts, system alerts and push, and each of those has its own switch. A followed thread also covers its side chats and what its subagents ask.

Following a thread on your phone does not follow it on your laptop.

## Get alerts while T3 Code is closed

Turn on **Push notifications on this device** in **Settings → General → Notifications**, and allow notifications when your browser asks.

- Your browser needs an HTTPS address, such as one from [remote access](./remote-access.md). On iPhone and iPad, add T3 Code to the Home Screen and turn push on from there.
- The computer that runs your threads must be on and online. It sends the alert through your browser maker's push service, encrypted.
- An alert shows the start of the latest message, error, question or approval request. Turn off **Show message preview** to send only the thread title and its status.
- While a T3 Code window is visible, that window alerts you instead of push.
- No device gets a push for a thread you are already using: it is open in the window you are in, and you touched, typed or scrolled there in the last two minutes.
- Push ignores the sidebar's project filter and hidden tags.
- On Android, tapping an alert opens the installed web app instead of a browser tab, once you have opened that app at least once.

Signing a device out also stops its push notifications.

## Answer from the notification

Some browsers, such as Chrome on Android, put buttons on push alerts.

- **Reply** sends what you type to the thread without opening T3 Code. It follows your **Follow-up behavior** setting when the agent is still working. If the browser cannot take text in a notification, Reply opens the thread instead. If sending fails, the thread opens with your text in the composer.
- **Approve** and **Deny** answer that one request. Approve allows it once. Anyone who can use your notifications can use these buttons.

A question gets a Reply button only when it is a single question that accepts your own words. Alerts from environments other than the one that serves the app have no buttons.

For the iOS and Android apps, see [Mobile notifications](./mobile-notifications.md).
