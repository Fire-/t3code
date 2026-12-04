import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  createHashHistory,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import {
  dismissContextMenu,
  isContextMenuOpen,
  showContextMenuFallback,
} from "../contextMenuFallback";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import { registerModelPickerContent } from "../modelPickerVisibility";
import { usePanelAnimationSettings, usePanelNavigationSuppression } from "../panelAnimations";
import { Dialog, DialogPopup, DialogTitle } from "./ui/dialog";

vi.mock(import("../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+b", command: "sidebar.toggle", when: "!terminalFocus" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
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
});

function PanelAnimationReader() {
  return (
    <output data-panel-animation-reader="">{String(usePanelAnimationSettings().active)}</output>
  );
}

function SuppressionProbe(props: { readonly navigationKey: string; readonly animated: boolean }) {
  return (
    <output>{String(usePanelNavigationSuppression(props.navigationKey, props.animated))}</output>
  );
}

function ShellRoute() {
  return (
    <AppSidebarLayout>
      <PanelAnimationReader />
      <Outlet />
    </AppSidebarLayout>
  );
}

/** Every value `read` took on after this call, in order; frames may pass between assertions. */
function recordChanges(target: Element, read: () => string | null) {
  const seen: Array<string | null> = [];
  let last = read();
  const observer = new MutationObserver(() => {
    const next = read();
    if (next !== last) seen.push(next);
    last = next;
  });
  observer.observe(target, {
    attributes: true,
    characterData: true,
    childList: true,
    subtree: true,
  });
  return { seen, [Symbol.dispose]: () => observer.disconnect() };
}

describe("panel animations across a navigation", () => {
  it("stay on until the next route renders, then hold off until it has painted", async () => {
    await page.viewport(1280, 800);
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, panelAnimationDurationMs: 200 });
    const loaded = Promise.withResolvers<null>();
    const root = createRootRoute({ component: ShellRoute });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/", component: () => <p>First</p> }),
        createRoute({
          getParentRoute: () => root,
          path: "/next",
          loader: () => loaded.promise,
          component: () => <p>Next</p>,
        }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
      disableGlobalCatchBoundary: true,
    });
    await using screen = await render(<RouterProvider router={router} />, {
      router: false, // the routes under test are this router's
    });
    const wrapper = screen.container.querySelector('[data-slot="sidebar-wrapper"]')!;
    const reader = screen.container.querySelector("[data-panel-animation-reader]")!;
    await vi.waitFor(() => {
      expect(wrapper.getAttribute("data-panel-animations")).toBe("true");
      expect(reader.textContent).toBe("true");
    });
    using attribute = recordChanges(wrapper, () => wrapper.getAttribute("data-panel-animations"));
    using context = recordChanges(reader, () => reader.textContent);

    let navigation = Promise.resolve();
    await act(() => {
      navigation = router.navigate({ href: "/next" });
    });
    expect(router.state.location.pathname).toBe("/next");
    await expect.element(screen.getByText("First")).toBeInTheDocument();
    expect([attribute.seen, context.seen]).toEqual([[], []]);

    await act(async () => {
      loaded.resolve(null);
      await navigation;
    });
    await expect.element(screen.getByText("Next")).toBeInTheDocument();
    await vi.waitFor(() =>
      expect([attribute.seen, context.seen]).toEqual([
        ["false", "true"],
        ["false", "true"],
      ]),
    );
  });

  it("are never held off while they are switched off", async () => {
    await using screen = await render(<SuppressionProbe navigationKey="/a" animated={false} />);
    const output = screen.container.querySelector("output")!;
    expect(output.textContent).toBe("false");
    using suppressed = recordChanges(output, () => output.textContent);
    await screen.rerender(<SuppressionProbe navigationKey="/b" animated={false} />);
    expect(suppressed.seen).toEqual([]);
  });
});

// Android's back gesture pops real browser history, which a memory router never consults.
async function renderWithBrowserHistory(threadPage: ReactNode) {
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
  await expect.element(page.getByText("Home page")).toBeVisible();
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
    const unregisterPicker = "picker" in testCase ? registerModelPickerContent() : () => {};
    using _picker = { [Symbol.dispose]: unregisterPicker };
    if ("dialog" in testCase) {
      await expect.element(page.getByRole("dialog", { name: "Rename thread" })).toBeVisible();
    }

    window.history.back();
    await expect.element(page.getByText("Home page")).toBeInTheDocument();
    expect(app.sidebarState()).toBe(sidebarBefore);
  });
});
