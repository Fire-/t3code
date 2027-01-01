import { useBlocker, useRouter } from "@tanstack/react-router";
import { useEffect } from "react";

import { isCommandPaletteOpen } from "../commandPaletteBus";
import { dismissContextMenu, isContextMenuOpen } from "../contextMenuFallback";
import { startBackEntry } from "../lib/backEntry";
import { isModelPickerOpen } from "../modelPickerVisibility";
import { resolveThreadRouteTarget } from "../threadRoutes";
import { useSidebar } from "./ui/sidebar";

// Base UI marks an open popup with data-open, the open sidebar sheet included.
const OPEN_OVERLAY_SELECTOR = ["dialog", "alertdialog", "menu", "listbox"]
  .map((role) => `[role="${role}"][data-open]:not([data-sidebar="sidebar"])`)
  .join(", ");

function isOverlayOpen(): boolean {
  return (
    isModelPickerOpen() ||
    isCommandPaletteOpen() ||
    document.querySelector(OPEN_OVERLAY_SELECTOR) !== null
  );
}

/** On a phone, back closes the open thread list, and on a thread opens it, instead of leaving. */
export function ToggleSidebarOnBack() {
  const { isMobile, openMobile, setOpenMobile, closeMobileWithoutFocusReturn } = useSidebar();
  const router = useRouter();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the first interaction, which browser history needs before it can add an entry
  useEffect(() => {
    if (!isMobile) return;
    return startBackEntry(router, {
      shouldAdd: () => resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {}) !== null,
      // Both entries show the same page, so with something open over it back would seem to do nothing.
      onUnhandledBack: () => {
        if (!isOverlayOpen()) return;
        (document.activeElement ?? document.body).dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      },
    });
  }, [isMobile, router]);
  useBlocker({
    shouldBlockFn: ({ action, current }) => {
      if (action !== "BACK" || !isMobile) return false;
      // The fallback context menu is plain DOM, so the open-overlay check cannot see it.
      if (isContextMenuOpen()) {
        dismissContextMenu(false);
        return true;
      }
      // Whatever else is open over the page keeps its own back behavior.
      if (isOverlayOpen()) return false;
      if (openMobile) {
        closeMobileWithoutFocusReturn();
        return true;
      }
      const params: Readonly<Record<string, string | undefined>> = current.params;
      if (!resolveThreadRouteTarget(params)) return false;
      setOpenMobile(true);
      return true;
    },
    enableBeforeUnload: false,
  });
  return null;
}
