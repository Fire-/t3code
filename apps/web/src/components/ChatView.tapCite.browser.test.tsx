import { createMemoryHistory } from "@tanstack/react-router";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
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
  emitThreadEvent,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  isThreadSubscribed,
  threadWithHistory,
  userItem,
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

async function openTapCiteThread(name: string, thread = threadWithHistory(name, 1)) {
  const realMatchMedia = window.matchMedia.bind(window);
  const touch = vi
    .spyOn(window, "matchMedia")
    .mockImplementation((query) => realMatchMedia(query === "(pointer: coarse)" ? "all" : query));
  await page.viewport(390, 844);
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
  await userEvent.click(page.getByRole("button", { name: "Cite items" }).first());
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
it("cites the user's own message from the same switch, marked as theirs", async () => {
  await using thread = await openTapCiteThread("tap-cite-own-message");

  await act(() => tap(page.getByText("tap-cite-own-message: question 0").element()));

  await expect.element(thread.commentBox).toBeVisible();
  await vi.waitFor(() =>
    expect(thread.citationChips()).toEqual([
      expect.stringMatching(/^You.*tap-cite-own-message: question 0/),
    ]),
  );
  expect(thread.prompt()).toMatch(/^\[User quote\]\(t3-citation:\/\/v1\/.*&author=user\)/);
});
it("long-press selection on the user's own message cites it with the Cite chip", async () => {
  await using thread = await openTapCiteThread("tap-cite-own-selection");
  const text = page.getByText("tap-cite-own-selection: question 0").element();

  await act(() => {
    text.dispatchEvent(
      new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", isPrimary: true }),
    );
    text.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    text.dispatchEvent(
      new PointerEvent("pointercancel", { bubbles: true, pointerType: "touch", isPrimary: true }),
    );
    window.getSelection()?.setBaseAndExtent(text.firstChild!, 0, text.firstChild!, 8);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await userEvent.click(page.getByRole("button", { name: "Cite selection" }));

  await expect.element(thread.commentBox).toBeVisible();
  expect(thread.citationChips()).toEqual([expect.stringMatching(/^You.*tap-cite/)]);
  expect(thread.prompt()).toMatch(
    /^\[User quote\]\(t3-citation:\/\/v1\/.*text=tap-cite&.*&author=user\)/,
  );
});

it("stays on while other agents write and history loads, and ends when the user sends", async () => {
  // The only loaded prompt is another agent's, as in a busy thread whose opening page
  // holds none of the user's own messages.
  const history = threadWithHistory("tap-cite-others", 1);
  const runId = history.runs[0]!.id;
  await using _thread = await openTapCiteThread("tap-cite-others", {
    ...history,
    items: [
      { ...userItem(history.id, runId, "agent-prompt", 2, "Build it"), createdBy: "agent" },
      { ...history.items[1]!, ordinal: 3 },
    ],
  });
  const toggle = page.getByRole("button", { name: "Cite items" }).first();
  const receive = async (
    createdBy: "user" | "agent",
    ordinal: number,
    startedAt: string,
    text: string,
  ) => {
    await act(() =>
      emitThreadEvent(history.id, {
        type: "turn-item.updated",
        payload: {
          ...userItem(history.id, runId, `message-${ordinal}`, ordinal, text),
          createdBy,
          startedAt: DateTime.makeUnsafe(startedAt),
        },
      }),
    );
    await expect.element(page.getByText(text, { exact: false }).first()).toBeVisible();
  };
  await vi.waitFor(() => expect(isThreadSubscribed(history.id)).toBe(true));

  await receive("user", 0, "2026-03-17T18:00:00.000Z", "My older question");
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");

  await receive("agent", 4, "2026-03-17T21:00:00.000Z", "Builder reply");
  await expect.element(toggle).toHaveAttribute("aria-pressed", "true");

  await receive("user", 5, "2026-03-17T22:00:00.000Z", "My next question");
  await expect.element(toggle).toHaveAttribute("aria-pressed", "false");
});
