import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Memory settings saves a likely secret only when told to, deletes it, and turns off per project",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await t3.open("/settings/memory");
    await expect(screen.getByText("Nothing saved yet")).toBeVisible();

    await screen.getByRole("button", "Add fact").tap();
    // 61 characters of 3 bytes each: the limit counts bytes.
    await screen.getByRole("textbox", "Fact").fill("界".repeat(61));
    await expect(screen.getByText("183 / 180 bytes")).toBeVisible();
    await expect(screen.getByRole("button", "Save fact")).toBeDisabled();

    await screen.getByRole("textbox", "Fact").fill("password=hunter2");
    await screen.getByRole("button", "Save fact").tap();
    await expect(screen.getByRole("button", "Save anyway")).toBeVisible();
    await app.screenshot("secret-warning");
    await screen.getByRole("button", "Save anyway").tap();
    await expect(screen.getByRole("button", "Actions for F1")).toBeVisible();

    // Pinning saves the same text again, which must not ask about the secret again.
    await screen.getByRole("button", "Actions for F1").tap();
    await screen.getByRole("menuitem", "Pin").tap();
    await expect(screen.getByLabel("Pinned")).toBeVisible();
    await app.screenshot("saved-fact");

    await screen.getByRole("button", "Actions for F1").tap();
    await screen.getByRole("menuitem", "Delete").tap();
    await screen.getByRole("checkbox").tap();
    await screen.getByRole("button", "Delete fact").tap();
    await expect(screen.getByText("Nothing saved yet")).toBeVisible();

    const preview = browser.locator("#memory-preview button");
    await screen.getByRole("button", "Project scope: All projects").tap();
    await screen.getByRole("menuitemradio").filter({ hasText: "demo" }).tap();
    await expect(screen.getByText("Nothing yet.", { exact: false })).toBeVisible();
    await screen.getByRole("combobox", "Agent memory").tap();
    await screen.getByRole("option", "Off").tap();
    await expect(preview).toContainText("memory is off");
    await screen.getByRole("button", "Project scope: demo").tap();
    await screen.getByRole("menuitemradio").filter({ hasText: "All projects" }).tap();
    await expect(preview).toContainText("3,500 bytes");
  },
);
