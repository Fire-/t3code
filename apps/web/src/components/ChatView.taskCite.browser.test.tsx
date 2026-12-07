import { createMemoryHistory } from "@tanstack/react-router";
import type * as Context from "effect/Context";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { readComposerDraftPrompt } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithTodoList,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

/** A finger tap as Android Chrome reports it, compatibility mouse events included. */
function tap(element: Element) {
  const { left, top, width, height } = element.getBoundingClientRect();
  const clientX = left + Math.min(width / 2, 20);
  const clientY = top + height / 2;
  const touch = new Touch({ identifier: 1, target: element, clientX, clientY });
  const pointer = { bubbles: true, cancelable: true, composed: true, clientX, clientY };
  const touchPointer = { ...pointer, pointerType: "touch", isPrimary: true, pointerId: 1 };
  element.dispatchEvent(new PointerEvent("pointerdown", { ...touchPointer, buttons: 1 }));
  element.dispatchEvent(
    new TouchEvent("touchstart", {
      ...pointer,
      touches: [touch],
      targetTouches: [touch],
      changedTouches: [touch],
    }),
  );
  element.dispatchEvent(new PointerEvent("pointerup", touchPointer));
  element.dispatchEvent(new TouchEvent("touchend", { ...pointer, changedTouches: [touch] }));
  element.dispatchEvent(new MouseEvent("mousedown", { ...pointer, buttons: 1 }));
  element.dispatchEvent(new MouseEvent("mouseup", pointer));
  element.dispatchEvent(new MouseEvent("click", pointer));
}

async function openTaskCiteThread(name: string) {
  const realMatchMedia = window.matchMedia.bind(window);
  const touch = vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) => realMatchMedia(query === "(pointer: coarse)" ? "all" : query));
  await page.viewport(390, 844);
  const thread = threadWithTodoList(name, [
    { id: "step-1", text: "Reload the phone tab", status: "completed" },
    { id: "step-2", text: "Waiting on fire: confirm the tab renders", status: "pending" },
    { id: "step-3", text: "Waiting on fire: resend the screenshot", status: "pending" },
    { id: "step-4", text: "Waiting on fire (phone): double-tap Send", status: "pending" },
  ]);
  const environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false });
  const opening = page.getByText(`Answer 0 for ${thread.id}.`);
  await expect.element(opening).toBeVisible();
  return {
    opening,
    tasksLine: page.getByRole("button", { name: /Tasks 1\/4/ }),
    waitingRow: page.getByRole("button", { name: /Waiting on fire: resend the screenshot/ }),
    waitingPill: page.getByRole("button", { name: "Waiting (3)" }),
    plainRow: page.getByRole("button", { name: /Reload the phone tab/ }),
    commentBox: page.getByRole("textbox", { name: "Comment on the cited task" }),
    prompt: () => readComposerDraftPrompt(scopeThreadRef(ENVIRONMENT_ID, thread.id)) ?? "",
    taskChips: () =>
      Array.from(
        document.querySelectorAll<HTMLElement>('[data-task-citation-chip="true"]'),
        (chip) => chip.textContent ?? "",
      ),
    async [Symbol.asyncDispose]() {
      await app[Symbol.asyncDispose]();
      environment[Symbol.dispose]();
      touch[Symbol.dispose]();
    },
  };
}

it("tapping a Tasks row cites the item, closes the popover and docks the comment editor", async () => {
  await using thread = await openTaskCiteThread("task-cite-tap");

  // A synthetic tap, not a mouse move: the trigger also opens on hover, which a click would toggle.
  await act(() => tap(thread.tasksLine.element()));
  await expect.element(thread.waitingRow).toBeVisible();

  await act(() => tap(thread.waitingRow.element()));

  // The popover closed; the cite chip sits in the composer with its comment editor docked.
  await vi.waitFor(() => expect(thread.taskChips()).toHaveLength(1));
  await vi.waitFor(() =>
    expect(
      document.querySelector('[data-slot="popover-popup"][aria-label="Tasks 1/4"]'),
    ).toBeNull(),
  );
  expect(thread.taskChips()[0]).toContain("resend the screenshot");
  expect(thread.prompt()).toContain("t3-task-cite://v1/step-3");
  await expect.element(thread.commentBox).toBeVisible();
  // The quote preview stands in for the closed popover: index, status and the task text.
  const preview = document.querySelector<HTMLElement>('[data-task-cite-preview="true"]');
  expect(preview?.textContent).toContain("#3 of 4");
  expect(preview?.textContent).toContain("Not started");
  expect(preview?.textContent).toContain("Waiting on fire: resend the screenshot");
  // Unfocused on touch, so the soft keyboard stays down until the field is tapped.
  expect(document.activeElement?.tagName).not.toBe("TEXTAREA");

  await userEvent.click(thread.commentBox);
  await userEvent.keyboard("Already did, looks good now.");
  await userEvent.click(page.getByRole("button", { name: "Save", exact: true }));

  await vi.waitFor(() =>
    expect(
      document.querySelector('[data-slot="popover-popup"][aria-label="Edit task cite comment"]'),
    ).toBeNull(),
  );
  expect(thread.prompt()).toContain("comment=Already+did%2C+looks+good+now.");
  expect(thread.taskChips()[0]).toContain("Already did, looks good now.");
});

it("the Waiting pill filters the popover down to the steps waiting on fire", async () => {
  await using thread = await openTaskCiteThread("task-cite-waiting");

  await act(() => tap(thread.tasksLine.element()));
  await expect.element(thread.waitingRow).toBeVisible();
  await expect.element(thread.plainRow).toBeVisible();

  await userEvent.click(thread.waitingPill);

  await expect.element(thread.waitingRow).toBeVisible();
  await vi.waitFor(() =>
    expect(
      document.querySelector('[data-slot="popover-popup"][aria-label="Tasks 1/4"]')?.textContent ??
        "",
    ).not.toContain("Reload the phone tab"),
  );
  // The pill toggles back to the whole list.
  await userEvent.click(thread.waitingPill);
  await expect.element(thread.plainRow).toBeVisible();

  // With the filter on, a row still cites its position in the full list, not in the filtered one:
  // "resend the screenshot" is the second waiting step but the third item overall.
  await userEvent.click(thread.waitingPill);
  await act(() => tap(thread.waitingRow.element()));
  await vi.waitFor(() => expect(thread.taskChips()).toHaveLength(1));
  const preview = document.querySelector<HTMLElement>('[data-task-cite-preview="true"]');
  expect(preview?.textContent).toContain("#3 of 4");
  expect(thread.prompt()).toContain("index=3");
  expect(thread.prompt()).toContain("total=4");
});
