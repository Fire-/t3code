import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { NotificationScopeSetting, PushNotificationSetting } from "./NotificationSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";

const settingsPage = (children: ReactNode) => (
  <SettingsScopeProvider search={{}} onChange={() => {}} deviceOnly>
    {children}
  </SettingsScopeProvider>
);

it.each([
  ["denied", /Allow notifications for this site/],
  // No machine is connected here, so no server accepts a subscription.
  ["granted", /Could not turn on push notifications/],
] as const)("leaves push off and says why when permission is %s", async (permission, reason) => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  using _notification = stubGlobal("Notification", {
    permission,
    requestPermission: async () => permission,
  });
  await using screen = await render(settingsPage(<PushNotificationSetting />));
  const toggle = screen.getByRole("switch", { name: "Push notifications on this device" });
  await userEvent.click(toggle);
  await expect.element(screen.getByText(reason)).toBeVisible();
  await expect.element(toggle).not.toBeChecked();
  expect(getClientSettings().pushNotificationsEnabled).toBe(false);
});

it("saves which threads notify this device", async () => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  await using screen = await render(settingsPage(<NotificationScopeSetting />));
  const trigger = screen.getByRole("combobox", { name: "Notify for" });
  await expect.element(trigger).toHaveTextContent("All threads");
  await userEvent.click(trigger);
  await userEvent.click(page.getByRole("option", { name: "Followed threads only" }));
  await vi.waitFor(() => expect(getClientSettings().notificationScope).toBe("followed"));
});
