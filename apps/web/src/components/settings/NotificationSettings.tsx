import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type { NotificationScope } from "@t3tools/contracts/settings";
import { msg, type Msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { isElectron } from "../../env";
import { disableWebPush, enableWebPush, webPushSupported } from "../../webPush";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  NOTIFICATION_MODE_LABELS,
  unlockNotificationAudio,
} from "../../threadNotifications";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function NotificationSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const mode = useScopedSettings((settings) => settings.notificationMode);
  const updateSettings = useUpdateScopedSettings();
  const [permissionMessage, setPermissionMessage] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);

  return (
    <SettingsRow
      {...searchableSetting("thread-notifications")}
      description={
        permissionMessage ??
        gt`System alerts when a thread finishes, fails, or needs input or approval. Applies to this device while T3 Code is open.`
      }
      control={
        <Select
          value={mode}
          disabled={requesting}
          onValueChange={async (value) => {
            if (
              value !== "off" &&
              value !== "notifications" &&
              value !== "sound" &&
              value !== "notifications-and-sound"
            )
              return;
            setPermissionMessage(null);
            if (hasNotificationSound(value)) unlockNotificationAudio();
            if (hasDesktopNotifications(value)) {
              if (typeof Notification === "undefined" || !window.isSecureContext) {
                setPermissionMessage(
                  gt`Notifications need a supported browser over HTTPS, or the desktop app. Sound only is still available.`,
                );
                return;
              }
              setRequesting(true);
              const permission = await settlePromise(() => Notification.requestPermission());
              setRequesting(false);
              if (permission._tag === "Failure") {
                setPermissionMessage(
                  gt`Notifications are unavailable in this browser. Sound only is still available.`,
                );
                return;
              }
              if (permission.value !== "granted") {
                setPermissionMessage(
                  gt`Allow notifications in your browser or system settings, then choose this option again. Sound only is still available.`,
                );
                return;
              }
            }
            updateSettings({ notificationMode: value });
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={gt`Thread notifications`}>
            <SelectValue>{m(NOTIFICATION_MODE_LABELS[mode])}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {Object.entries(NOTIFICATION_MODE_LABELS).map(([value, label]) => (
              <SelectItem key={value} hideIndicator value={value}>
                {m(label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

const NOTIFICATION_SCOPE_LABELS = {
  all: msg("All threads"),
  followed: msg("Followed threads only"),
  off: msg({ context: "notification scope, no thread notifies" })`Off`,
} satisfies Record<NotificationScope, string | Msg>;

export function NotificationScopeSetting() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const scope = useScopedSettings((settings) => settings.notificationScope);
  const updateSettings = useUpdateScopedSettings();
  return (
    <SettingsRow
      {...searchableSetting("notification-scope")}
      description={
        <T>
          Applies to sounds, toasts, system alerts and push on this device. Follow a thread with the
          bell in its header.
        </T>
      }
      control={
        <Select
          value={scope}
          onValueChange={(value) => {
            if (value !== null) updateSettings({ notificationScope: value });
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={gt`Notify for`}>
            <SelectValue>{m(NOTIFICATION_SCOPE_LABELS[scope])}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {(["all", "followed", "off"] as const).map((value) => (
              <SelectItem key={value} hideIndicator value={value}>
                {m(NOTIFICATION_SCOPE_LABELS[value])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

export function PushNotificationSetting() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const enabled = useScopedSettings((settings) => settings.pushNotificationsEnabled);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const supported = webPushSupported();
  const unsupported = isElectron
    ? gt`The desktop app sends its own alerts while it runs. Turn this on in a browser or an installed web app.`
    : gt`This browser cannot receive push notifications. Use HTTPS and, on iPhone or iPad, add T3 Code to the Home Screen first.`;
  return (
    <SettingsRow
      {...searchableSetting("push-notifications")}
      description={
        supported
          ? (problem ??
            gt`Alerts this device while T3 Code is closed or in the background. Sends only the thread title and its status.`)
          : unsupported
      }
      control={
        <Switch
          checked={supported && enabled && Notification.permission === "granted"}
          disabled={!supported || saving}
          onCheckedChange={async (checked) => {
            setProblem(null);
            setSaving(true);
            const result = checked ? await enableWebPush() : await disableWebPush();
            setSaving(false);
            if (result === "denied") {
              setProblem(
                gt`Allow notifications for this site in your browser or system settings, then turn this on again.`,
              );
            } else if (result === "failed") {
              setProblem(
                gt`Could not turn on push notifications. Check that a machine is connected and that this browser allows push messages.`,
              );
            }
          }}
          aria-label={gt`Push notifications on this device`}
        />
      }
    />
  );
}
