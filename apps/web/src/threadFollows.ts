import { threadKey } from "@t3tools/client-runtime/state/entities";
import { withThreadFollowed } from "@t3tools/client-runtime/state/thread-follows";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { getMessages, msg } from "gt-react";

import { stackedThreadToast, toastManager } from "./components/ui/toast";
import {
  getClientSettings,
  persistClientSettingsUpdate,
  updateClientSettings,
  useClientSettings,
} from "./hooks/useSettings";

export const isThreadFollowed = (ref: ScopedThreadRef): boolean =>
  getClientSettings().followedThreadKeys.includes(threadKey(ref));

export function useThreadFollowed(ref: ScopedThreadRef): boolean {
  const key = threadKey(ref);
  return useClientSettings((settings) => settings.followedThreadKeys.includes(key));
}

/** Follows or unfollows a thread on this client only. */
export async function setThreadFollowed(ref: ScopedThreadRef, followed: boolean): Promise<void> {
  await persistClientSettingsUpdate((current) => ({
    ...current,
    followedThreadKeys: withThreadFollowed(current.followedThreadKeys, ref, followed),
  }));
  const settings = getClientSettings();
  const silent =
    settings.notificationMode === "off" &&
    !settings.inAppNotificationsEnabled &&
    !settings.pushNotificationsEnabled;
  const followedOnly = settings.notificationScope === "followed";
  if (!followed || (followedOnly && !silent)) return;
  const m = await getMessages();
  const toastId = toastManager.add(
    stackedThreadToast({
      type: "info",
      title: m(msg("Following on this device")),
      description: silent
        ? m(msg("Notifications are off on this device."))
        : m(msg("Every thread can still notify this device.")),
      data: { hideCopyButton: true },
      ...(followedOnly
        ? {}
        : {
            actionProps: {
              children: m(msg("Notify for followed only")),
              onClick: () => {
                toastManager.close(toastId);
                void updateClientSettings({ notificationScope: "followed" });
              },
            },
          }),
    }),
  );
}
