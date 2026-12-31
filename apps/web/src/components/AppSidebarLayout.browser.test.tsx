import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import {
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { type ReactNode, useState } from "react";

import { act, render, stubGlobal } from "../../test/render";
import { SidebarFooter, SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "./ui/sidebar";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import {
  dismissContextMenu,
  isContextMenuOpen,
  showContextMenuFallback,
} from "../contextMenuFallback";
import { registerModelPickerContent } from "../modelPickerVisibility";

import { Dialog, DialogPopup, DialogTitle, DialogTrigger } from "./ui/dialog";

vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+b", command: "sidebar.toggle", when: "!terminalFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});

// Android's back gesture pops real browser history, which a memory router never consults.
async function renderWithBrowserHistory(threadPage: ReactNode, startText = "Home page") {
  const startHref = window.location.href;
  const root = createRootRoute({
    component: () => (
      <AppSidebarLayout>
        <Outlet />
      </AppSidebarLayout>
    ),
  });
  const routeTree = root.addChildren([
    createRoute({ getParentRoute: () => root, path: "/", component: () => <p>Home page</p> }),
    createRoute({ getParentRoute: () => root, path: "/usage", component: () => <p>Usage page</p> }),
    createRoute({
      getParentRoute: () => root,
      path: "/$environmentId/$threadId",
      component: () => threadPage,
    }),
  ]);
  const router = createRouter({
    routeTree,
    history: createHashHistory(),
    disableGlobalCatchBoundary: true,
  });
  const screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(page.getByText(startText)).toBeVisible();
  return {
    router,
    sidebarState: () =>
      screen.container
        .querySelector('[data-slot="sidebar-wrapper"]')
        ?.getAttribute("data-sidebar-state"),
    async [Symbol.asyncDispose]() {
      await screen[Symbol.asyncDispose]();
      window.history.replaceState(window.history.state, "", startHref);
    },
  };
}

/** Makes the current entry read as the first of its page load, whatever earlier tests left behind. */
function startSessionHere(path: string, behind: ReadonlyArray<{ sameDocument: boolean }> = []) {
  const startHref = window.location.href;
  window.history.replaceState(null, "", `#${path}`);
  const { navigation } = window;
  const currentKey = navigation.currentEntry!.key;
  const earlier = new Set(navigation.entries().map((entry) => entry.key));
  const entries = () =>
    navigation.entries().filter(({ key }) => key === currentKey || !earlier.has(key));
  const stub = stubGlobal("navigation", {
    entries: () => [...behind, ...entries()],
    get currentEntry() {
      const { key } = navigation.currentEntry!;
      return { index: behind.length + entries().findIndex((entry) => entry.key === key) };
    },
  });
  return {
    entries,
    [Symbol.dispose]() {
      stub[Symbol.dispose]();
      window.history.replaceState(null, "", startHref);
    },
  };
}

describe("back on a phone when the app opened straight into a thread", () => {
  it.each([
    { name: "nothing", behind: [] },
    { name: "an earlier page load", behind: [{ sameDocument: false }] },
  ])("with $name behind it, one interaction lets back open the sidebar", async ({ behind }) => {
    await page.viewport(414, 896);
    using session = startSessionHere("/env-1/thread-1", behind);
    let mounts = 0;
    function ThreadPage() {
      useState(() => (mounts += 1));
      return <p>Thread page</p>;
    }
    await using app = await renderWithBrowserHistory(<ThreadPage />, "Thread page");
    const pushState = vi.spyOn(window.history, "pushState");
    using _pushState = pushState;

    await page.getByText("Thread page").click();
    await page.getByText("Thread page").click();
    expect(pushState).toHaveBeenCalledTimes(1);
    expect(session.entries()).toHaveLength(2);

    window.history.back();
    await vi.waitFor(() => expect(app.sidebarState()).toBe("expanded"));
    expect(session.entries()).toHaveLength(2);
    expect(window.location.hash).toBe("#/env-1/thread-1");

    window.history.back();
    await vi.waitFor(() => expect(app.sidebarState()).toBe("collapsed"));
    expect(window.location.hash).toBe("#/env-1/thread-1");
    await page.getByText("Thread page").click();
    expect(pushState).toHaveBeenCalledTimes(1);
    expect(mounts).toBe(1);
  });

  it("closes an open dialog instead of appearing to do nothing", async () => {
    await page.viewport(414, 896);
    using _session = startSessionHere("/env-1/thread-1");
    await using _app = await renderWithBrowserHistory(
      <Dialog>
        <DialogTrigger>Rename</DialogTrigger>
        <DialogPopup>
          <DialogTitle>Rename thread</DialogTitle>
        </DialogPopup>
      </Dialog>,
      "Rename",
    );
    await page.getByRole("button", { name: "Rename" }).click();
    const dialog = page.getByRole("dialog", { name: "Rename thread" });
    await expect.element(dialog).toBeVisible();

    window.history.back();
    await expect.element(dialog).not.toBeInTheDocument();
  });

  it.each([
    { name: "a session that started on another page", width: 414, start: "/" },
    { name: "a wide window", width: 1280, start: "/env-1/thread-1" },
  ])("adds no entry for $name", async ({ width, start }) => {
    await page.viewport(width, 896);
    using session = startSessionHere(start);
    const startText = start === "/" ? "Home page" : "Thread page";
    await using app = await renderWithBrowserHistory(<p>Thread page</p>, startText);
    await page.getByText(startText).click();
    if (start === "/") {
      expect(session.entries()).toHaveLength(1);
      await app.router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: "env-1", threadId: "thread-1" },
      });
    }
    await page.getByText("Thread page").click();
    expect(session.entries()).toHaveLength(start === "/" ? 2 : 1);
  });
});

describe("back on a phone", () => {
  it("opens the sidebar from a thread, and the next back closes it", async () => {
    await page.viewport(414, 896);
    await using app = await renderWithBrowserHistory(<p>Thread page</p>);
    await app.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: "env-1", threadId: "thread-1" },
    });
    await expect.element(page.getByText("Thread page")).toBeVisible();
    expect(app.sidebarState()).toBe("collapsed");

    window.history.back();
    await vi.waitFor(() => expect(app.sidebarState()).toBe("expanded"));
    await vi.waitFor(() => expect(window.location.hash).toBe("#/env-1/thread-1"));

    window.history.back();
    await vi.waitFor(() => expect(app.sidebarState()).toBe("collapsed"));
    await vi.waitFor(() => expect(window.location.hash).toBe("#/env-1/thread-1"));
    await expect.element(page.getByText("Thread page")).toBeInTheDocument();
  });

  it("leaves focus off the toggle when back closes the sidebar", async () => {
    await page.viewport(414, 896);
    await using app = await renderWithBrowserHistory(<p>Thread page</p>);
    await app.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: "env-1", threadId: "thread-1" },
    });
    const toggle = page.getByRole("button", { name: "Toggle main sidebar" });
    await toggle.click();
    await vi.waitFor(() => expect(app.sidebarState()).toBe("expanded"));

    window.history.back();
    await vi.waitFor(() => expect(app.sidebarState()).toBe("collapsed"));
    await vi.waitFor(() => expect(window.location.hash).toBe("#/env-1/thread-1"));
    // The toggle reappears once the sheet finishes closing, after any focus return.
    await expect.element(toggle).toBeVisible();
    expect(document.activeElement).not.toBe(toggle.element());
  });

  it("closes an open context menu before touching the sidebar", async () => {
    await page.viewport(414, 896);
    await using app = await renderWithBrowserHistory(<p>Thread page</p>);
    await app.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: "env-1", threadId: "thread-1" },
    });
    await expect.element(page.getByText("Thread page")).toBeVisible();
    using _menu = { [Symbol.dispose]: () => dismissContextMenu(false) };
    void showContextMenuFallback([{ id: "rename", label: "Rename thread" }]);
    await expect.element(page.getByRole("menuitem", { name: "Rename thread" })).toBeVisible();

    window.history.back();
    await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
    await vi.waitFor(() => expect(window.location.hash).toBe("#/env-1/thread-1"));
    expect(isContextMenuOpen()).toBe(false);
    expect(app.sidebarState()).toBe("collapsed");
  });

  it("closes a sidebar opened on a page that is not a thread", async () => {
    await page.viewport(414, 896);
    await using app = await renderWithBrowserHistory(<p>Thread page</p>);
    await app.router.navigate({ to: "/usage" });
    await expect.element(page.getByText("Usage page")).toBeVisible();
    await page.getByRole("button", { name: "Toggle main sidebar" }).click();
    await vi.waitFor(() => expect(app.sidebarState()).toBe("expanded"));

    window.history.back();
    await vi.waitFor(() => expect(app.sidebarState()).toBe("collapsed"));
    await vi.waitFor(() => expect(window.location.hash).toBe("#/usage"));
    await expect.element(page.getByText("Usage page")).toBeInTheDocument();
  });

  it.each([
    { name: "a wide window", width: 1280, to: "thread" },
    { name: "an open model picker", width: 414, to: "thread", picker: true },
    { name: "an open dialog", width: 414, to: "thread", dialog: true },
    { name: "a page that is not a thread", width: 414, to: "usage" },
  ] as const)("leaves back alone on $name", async (testCase) => {
    await page.viewport(testCase.width, 896);
    await using app = await renderWithBrowserHistory(
      <>
        <p>Thread page</p>
        {"dialog" in testCase ? (
          <Dialog defaultOpen>
            <DialogPopup>
              <DialogTitle>Rename thread</DialogTitle>
            </DialogPopup>
          </Dialog>
        ) : null}
      </>,
    );
    const sidebarBefore = app.sidebarState();
    if (testCase.to === "usage") {
      await app.router.navigate({ to: "/usage" });
      await expect.element(page.getByText("Usage page")).toBeVisible();
    } else {
      await app.router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: "env-1", threadId: "thread-1" },
      });
      await expect.element(page.getByText("Thread page")).toBeVisible();
    }
    const unregisterPicker = "picker" in testCase ? registerModelPickerContent(document) : () => {};
    using _picker = { [Symbol.dispose]: unregisterPicker };
    if ("dialog" in testCase) {
      await expect.element(page.getByRole("dialog", { name: "Rename thread" })).toBeVisible();
    }

    window.history.back();
    await expect.element(page.getByText("Home page")).toBeInTheDocument();
    expect(app.sidebarState()).toBe(sidebarBefore);
  });
});
// The thread list needs live environments; the shortcut lives in the shell around it.
vi.mock(import("./Sidebar"), () => ({ default: (() => null) as never }));

import { AppSidebarLayout } from "./AppSidebarLayout";

describe("sidebar toggle shortcut", () => {
  it("leaves the key to a focused terminal when its rule excludes terminalFocus", async () => {
    await page.viewport(1280, 800);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(
      <AppSidebarLayout>
        <div data-terminal-owner="drawer">
          <textarea aria-label="Terminal input" />
        </div>
        <button type="button">Outside</button>
      </AppSidebarLayout>,
    );
    const wrapper = screen.container.querySelector('[data-slot="sidebar-wrapper"]')!;

    await userEvent.click(screen.getByRole("textbox", { name: "Terminal input" }));
    await userEvent.keyboard("{Control>}b{/Control}");
    expect(wrapper.getAttribute("data-sidebar-state")).toBe("expanded");

    await userEvent.click(screen.getByRole("button", { name: "Outside" }));
    await userEvent.keyboard("{Control>}b{/Control}");
    await vi.waitFor(() => expect(wrapper.getAttribute("data-sidebar-state")).toBe("collapsed"));
  });

  it("aligns the sidebar toggle icon with the sidebar icon column on Linux", async () => {
    await page.viewport(1280, 800);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    document.documentElement.classList.add("wco");
    const previousFontSize = document.documentElement.style.fontSize;
    try {
      await using screen = await render(
        <AppSidebarLayout>
          <div className="fixed bottom-0 left-0 w-64">
            <SidebarFooter>
              <SidebarMenu className="flex-row items-center">
                <SidebarMenuItem>
                  <SidebarMenuButton aria-label="Settings" size="icon">
                    <svg className="size-4" data-testid="footer-icon" />
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarFooter>
          </div>
        </AppSidebarLayout>,
      );

      const triggerIcon = screen.container.querySelector<SVGElement>(
        '[data-sidebar="trigger"] svg',
      )!;
      const footerIcon = screen.container.querySelector<SVGElement>('[data-testid="footer-icon"]')!;

      for (const fontSize of [16, 18]) {
        document.documentElement.style.fontSize = `${fontSize}px`;
        await vi.waitFor(() => {
          const triggerRect = triggerIcon.getBoundingClientRect();
          const footerRect = footerIcon.getBoundingClientRect();
          expect(triggerRect.left + triggerRect.width / 2).toBeCloseTo(
            footerRect.left + footerRect.width / 2,
            1,
          );
        });
      }

      document.documentElement.style.fontSize = "16px";
      await page.viewport(375, 800);
      await vi.waitFor(() => {
        const mobileTriggerRect = triggerIcon.getBoundingClientRect();
        const mobileFooterRect = footerIcon.getBoundingClientRect();
        expect(mobileTriggerRect.left + mobileTriggerRect.width / 2).toBeCloseTo(
          mobileFooterRect.left + mobileFooterRect.width / 2,
          1,
        );
      });
    } finally {
      document.documentElement.classList.remove("wco");
      document.documentElement.style.fontSize = previousFontSize;
    }
  });
});

// regression: #19079
it("disables macOS window dragging in native fullscreen and restores it on exit", async () => {
  using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  let setFullscreen: (fullscreen: boolean) => void;
  using _bridge = stubGlobal("desktopBridge", {
    getWindowFullscreenState: () => true,
    onWindowFullscreenStateChange: (listener: (fullscreen: boolean) => void) => {
      setFullscreen = listener;
      return () => {};
    },
    onMenuAction: () => () => {},
  });
  await using screen = await render(
    <AppSidebarLayout>
      <header className="drag-region" />
    </AppSidebarLayout>,
  );
  const titlebar = screen.getByRole("banner").element();
  const region = () => getComputedStyle(titlebar).getPropertyValue("-webkit-app-region");
  expect(region()).not.toBe("drag");
  await act(() => setFullscreen(false));
  expect(region()).toBe("drag");
});

it("leaves Pull requests on plain Escape, not on Shift+Escape or a dialog's Escape", async () => {
  await page.viewport(1280, 800);
  const layout = (dialog: boolean) => (
    <AppSidebarLayout>
      <button type="button">Outside</button>
      {dialog && (
        <div role="dialog" aria-modal="true">
          <button type="button">Inside</button>
        </div>
      )}
    </AppSidebarLayout>
  );
  await using screen = await render(layout(true), { router: "/pull-requests" });
  const router = screen.router!;
  using navigate = vi.spyOn(router, "navigate");

  await userEvent.click(screen.getByRole("button", { name: "Inside" }));
  await userEvent.keyboard("{Escape}");
  expect(navigate).not.toHaveBeenCalled();

  await screen.rerender(layout(false));
  await userEvent.click(screen.getByRole("button", { name: "Outside" }));
  await userEvent.keyboard("{Shift>}{Escape}{/Shift}");
  expect(navigate).not.toHaveBeenCalled();

  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(router.state.location.pathname).toBe("/"));
});
