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
  threadWithHistory,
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

async function openTapCiteThread(name: string) {
  const realMatchMedia = window.matchMedia.bind(window);
  const touch = vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) => realMatchMedia(query === "(pointer: coarse)" ? "all" : query));
  await page.viewport(390, 844);
  const thread = threadWithHistory(name, 1);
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
  await userEvent.click(page.getByRole("button", { name: "Cite items" }));
  return {
    opening,
    item: page.getByText("ran the tests", { exact: true }),
    commentBox: page.getByRole("textbox", { name: "Comment on selected text" }),
    prompt: () => readComposerDraftPrompt(scopeThreadRef(ENVIRONMENT_ID, thread.id)) ?? "",
    citationChips: () =>
      Array.from(
        document.querySelectorAll<HTMLElement>('[data-composer-citation-chip="true"]'),
        (chip) => chip.textContent ?? "",
      ),
    async [Symbol.asyncDispose]() {
      await app[Symbol.asyncDispose]();
      environment[Symbol.dispose]();
      touch[Symbol.dispose]();
    },
  };
}

it("tapping another item replaces a new cite whose comment is still empty", async () => {
  await using thread = await openTapCiteThread("tap-cite-replace-empty");

  await act(() => tap(thread.opening.element()));
  await expect.element(thread.commentBox).toBeVisible();
  expect(thread.citationChips()).toEqual([expect.stringContaining("Answer 0")]);

  await act(() => tap(thread.item.element()));

  await vi.waitFor(() =>
    expect(thread.citationChips()).toEqual([expect.stringContaining("ran the tests")]),
  );
  await expect.element(thread.commentBox).toBeVisible();
  expect(thread.prompt()).not.toContain("text=Answer+0");
});

it("tapping another item saves the open cite's comment and cites that item too", async () => {
  await using thread = await openTapCiteThread("tap-cite-replace-typed");

  await act(() => tap(thread.opening.element()));
  await expect.element(thread.commentBox).toBeVisible();
  await userEvent.click(thread.commentBox);
  await userEvent.keyboard("keep this");

  await act(() => tap(thread.item.element()));

  await vi.waitFor(() =>
    // A chip with a comment shows the comment.
    expect(thread.citationChips()).toEqual([
      expect.stringContaining("keep this"),
      expect.stringContaining("ran the tests"),
    ]),
  );
  expect(thread.prompt()).toContain("text=Answer+0");
  expect(thread.prompt()).toContain("comment=keep+this");
  await expect.element(thread.commentBox).toBeVisible();
  await expect.element(thread.commentBox).toHaveValue("");
});
