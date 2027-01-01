import { isElectron } from "~/env";
import { isEditableFocused } from "./editableFocus";
import { isHTMLElementOfAnyWindow } from "./ownerWindow";

export const SELECTION_MULTI_CLICK_INTERVAL_MS = 500;
const SELECTION_SCROLL_SETTLE_MS = 150;
const SELECTION_TOOLBAR_GAP = 6;
// What the browser draws below a touch selection: Chromium its handles, iOS Safari its Copy bar.
const TOUCH_HANDLE_HEIGHT = 32;
const IOS_COPY_BAR_HEIGHT = 64;
const SELECTION_TOOLBAR_MARGIN = 8;
// Where the cursor sits across the toolbar: over its first action, past the border and padding.
const RELEASE_INSET = 16;

// Touch selections keep changing under browser-owned drag handles, so their actions
// wait for the selection to settle before they appear.
const SELECTION_TOUCH_SETTLE_MS = 300;

export type SelectionPoint = { x: number; y: number };

type SelectionToolbarSpace = {
  bounds: SelectionRect;
  viewport: { width: number; height: number };
};

/** The widest a selection toolbar can be inside the visible part of `bounds`. */
export function resolveSelectionToolbarMaxWidth({ bounds, viewport }: SelectionToolbarSpace) {
  const width = Math.min(bounds.right, viewport.width) - Math.max(bounds.left, 0);
  return Math.max(0, width - 2 * SELECTION_TOOLBAR_MARGIN);
}

/**
 * Places a selection toolbar below the selection so it never covers the selected text. It lines up
 * with `releaseX`, where a mouse drag let go, or else with `anchorLeft`. Without room below inside
 * `bounds` and the window it goes above. Only a selection that leaves no room on either side is
 * overlapped, at its bottom edge.
 */
export function resolveSelectionToolbarPosition(
  options: SelectionToolbarSpace & {
    selection: { top: number; bottom: number };
    anchorLeft: number;
    releaseX?: number | null;
    touchClearance?: number;
    size: { width: number; height: number };
  },
) {
  const { bounds, selection, anchorLeft, releaseX, size, viewport } = options;
  const minLeft = Math.max(bounds.left, 0) + SELECTION_TOOLBAR_MARGIN;
  const maxLeft = Math.min(bounds.right, viewport.width) - SELECTION_TOOLBAR_MARGIN - size.width;
  const minTop = Math.max(bounds.top, 0) + SELECTION_TOOLBAR_MARGIN;
  const maxTop = Math.min(bounds.bottom, viewport.height) - SELECTION_TOOLBAR_MARGIN - size.height;
  const left = releaseX == null ? anchorLeft : releaseX - RELEASE_INSET;
  const below = Math.max(
    selection.bottom + (options.touchClearance ?? 0) + SELECTION_TOOLBAR_GAP,
    minTop,
  );
  const above = Math.min(selection.top - SELECTION_TOOLBAR_GAP - size.height, maxTop);
  return {
    x: Math.max(minLeft, Math.min(left, maxLeft)),
    y: below <= maxTop ? below : above >= minTop ? above : Math.max(minTop, maxTop),
  };
}

type SelectionRect = { left: number; top: number; right: number; bottom: number };

/** The boxes that clip `element`'s content, from itself up to but excluding `until`. */
export function selectionClipRects(element: Element | null, until: Element | null = null) {
  const clips: SelectionRect[] = [];
  for (let current = element; current && current !== until; current = current.parentElement) {
    const style = getComputedStyle(current);
    const clipX = style.overflowX !== "visible";
    const clipY = style.overflowY !== "visible";
    if (!clipX && !clipY) continue;
    const bounds = current.getBoundingClientRect();
    const left = bounds.left + current.clientLeft;
    const top = bounds.top + current.clientTop;
    clips.push({
      left: clipX ? left : -Infinity,
      right: clipX ? left + current.clientWidth : Infinity,
      top: clipY ? top : -Infinity,
      bottom: clipY ? top + current.clientHeight : Infinity,
    });
  }
  return clips;
}

export function isSelectionRectVisible(rect: SelectionRect, clips: readonly SelectionRect[]) {
  const { left, top, right, bottom } = intersectSelectionRects(rect, clips);
  return right > left && bottom > top;
}

export function intersectSelectionRects(rect: SelectionRect, clips: readonly SelectionRect[]) {
  let { left, top, right, bottom } = rect;
  for (const clip of clips) {
    left = Math.max(left, clip.left);
    top = Math.max(top, clip.top);
    right = Math.min(right, clip.right);
    bottom = Math.min(bottom, clip.bottom);
  }
  return { left, top, right, bottom };
}

/**
 * Interactive popovers pass getActionElement to keep editing their fields from replacing the
 * captured source selection.
 */
export function observeSelectionActions({
  element,
  getActionElement,
  restoreAfterScroll = false,
  immediateMultiClick = false,
  canHandleTouchSelection,
  onSelection,
  onDismiss,
}: {
  element: HTMLElement;
  getActionElement?: () => HTMLElement | null;
  restoreAfterScroll?: boolean;
  /**
   * Show double- and triple-click selections at once instead of waiting out the multi-click
   * interval. The action must then sit clear of the spot where a following click lands.
   */
  immediateMultiClick?: boolean;
  /** Only take over a touch context menu when this surface can act on the selection. */
  canHandleTouchSelection?: (target: EventTarget | null) => boolean;
  /**
   * `release` is where a single-click mouse drag let go; null for touch, pen, and every other
   * selection. `touch` identifies a touch or pen offer. `touchClearance` is the space to leave
   * below a native touch selection; 0 for every other one.
   */
  onSelection: (release: SelectionPoint | null, touch: boolean, touchClearance: number) => void;
  onDismiss: (reason: "interaction" | "cancel") => void;
}) {
  const document = element.ownerDocument;
  const view = document.defaultView!;
  let pointerDown = false;
  let gestureActive = false;
  let touchGesture = false;
  // The consumer shows touch offers as a chip that tracks its selection, not the
  // pointer, so a touch offer outlives taps and scrolls that leave the selection be.
  let touchOffer = false;
  let dismissed = false;
  let restorable = false;
  let restoreOnFocus = false;
  let release: SelectionPoint | null = null;
  let releaseTouch = false;
  let releaseTouchClearance = 0;
  let timer: number | null = null;
  let frame: number | null = null;
  let touch = false;
  // Above 0 while the browser's own handles own the selection.
  let touchClearance = 0;
  let clearanceBeforePress = 0;
  let selectedDuringPress = false;

  const isActionTarget = (target: EventTarget | null) =>
    target !== null && (getActionElement?.()?.contains(target as Node) ?? false);

  const cancelPending = () => {
    if (timer !== null) view.clearTimeout(timer);
    if (frame !== null) view.cancelAnimationFrame(frame);
    timer = frame = null;
  };
  const cancel = () => {
    cancelPending();
    pointerDown = gestureActive = touchGesture = touchOffer = false;
    touchClearance = clearanceBeforePress = 0;
    selectedDuringPress = false;
    dismissed = true;
    restorable = restoreOnFocus = false;
  };
  const dismiss = () => {
    cancel();
    onDismiss("cancel");
  };
  const schedule = (
    delay: number,
    touch: boolean,
    point: SelectionPoint | null = null,
    clearance = touchClearance,
  ) => {
    touchOffer = touch;
    restorable = true;
    release = point;
    releaseTouch = touch;
    releaseTouchClearance = clearance;
    touchClearance = clearance;
    dismissed = false;
    cancelPending();
    timer = view.setTimeout(() => {
      timer = null;
      frame = view.requestAnimationFrame(() => {
        frame = null;
        onSelection(point, touch, clearance);
      });
    }, delay);
  };
  const onContextMenu = (event: PointerEvent) => {
    const handleReleased = touchClearance > 0;
    // A touch long-press fires contextmenu while it selects text; that is not a
    // menu request. A later contextmenu for a native handle is different.
    if (touchGesture && !handleReleased && event.pointerType !== "mouse") {
      const active = document.activeElement;
      if (
        isHTMLElementOfAnyWindow(active) &&
        document.getSelection()?.isCollapsed === false &&
        isEditableFocused(active)
      ) {
        // Keep a focused composer from writing its caret over the reply selection.
        active.blur();
      }
      return;
    }
    cancel();
    onDismiss("interaction");
    if (
      !handleReleased &&
      (event.pointerType !== "touch" || !canHandleTouchSelection?.(event.target))
    )
      return;
    // The desktop app's edit menu opens over the selection handles. In a browser this event also
    // brings up the native Copy bar, which has to stay.
    if (isElectron) event.preventDefault();
    touchClearance = TOUCH_HANDLE_HEIGHT;
    dismissed = false;
    schedule(0, true, null, TOUCH_HANDLE_HEIGHT);
  };
  const onPointerCancel = (event: PointerEvent) => {
    // Chromium takes the pointer for the handles. No mouseup follows.
    if (touchClearance > 0 && event.pointerType === "touch") return;
    // Android ends a long-press with pointercancel once it owns the selection.
    if (touchGesture) {
      pointerDown = gestureActive = false;
      return;
    }
    dismiss();
  };
  const onPointerDown = (event: PointerEvent) => {
    if (!event.isPrimary) return;
    if (isActionTarget(event.target)) {
      cancel();
      return;
    }
    if (touchOffer && touchClearance === 0) {
      // A tap collapses the selection; its own selectionchange withdraws the chip.
      pointerDown = event.button === 0;
      return;
    }
    clearanceBeforePress = event.pointerType === "touch" ? touchClearance : 0;
    touchClearance = 0;
    cancelPending();
    touchGesture = touchOffer = false;
    pointerDown = event.button === 0;
    const inside = element.contains(event.target as Node);
    gestureActive = false;
    dismissed = true;
    restorable = restoreOnFocus = false;
    if (inside) onDismiss("interaction");
    else if (getActionElement?.()) onDismiss("cancel");
  };
  const onSelectionStart = (event: PointerEvent) => {
    if (!event.isPrimary) return;
    const target = event.target as Element | null;
    if (target?.closest("button, [role=button]")) return;
    gestureActive = event.button === 0 && !event.defaultPrevented;
    // Pens drive the same long-press selection UI as fingers.
    touchGesture = gestureActive && (event.pointerType === "touch" || event.pointerType === "pen");
    dismissed = !gestureActive;
    touch = event.pointerType === "touch";
    selectedDuringPress = false;
  };
  const onPointerUp = (event: PointerEvent) => {
    // Preventing pointerdown (for example on a toolbar) can suppress mouseup.
    if (!event.isPrimary || event.button !== 0) return;
    pointerDown = false;
    clearanceBeforePress = 0;
    // iOS Safari ends a long press here, without contextmenu or mouseup. A tap has not changed the
    // selection yet, so it still waits for mouseup.
    if (gestureActive && touch && selectedDuringPress && canHandleTouchSelection?.(event.target)) {
      gestureActive = false;
      touchClearance = IOS_COPY_BAR_HEIGHT;
      schedule(0, true, null, IOS_COPY_BAR_HEIGHT);
    }
  };
  const onMouseUp = (event: MouseEvent) => {
    if (event.button !== 0) return;
    pointerDown = false;
    if (!gestureActive) return;
    gestureActive = false;
    // A touch tap's compatibility mouseup must not speak for its gesture; touch
    // selections settle through selectionchange.
    if (touchGesture) return;
    if (event.detail >= 2) {
      schedule(immediateMultiClick ? 0 : SELECTION_MULTI_CLICK_INTERVAL_MS, false, null, 0);
    } else {
      schedule(0, false, { x: event.clientX, y: event.clientY }, 0);
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.currentTarget === document && event.composedPath().includes(element)) return;
    if (isActionTarget(event.target) && event.key !== "Escape") return;
    if (event.key === "Escape") {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (getActionElement?.()) {
        event.preventDefault();
        event.stopPropagation();
      }
      dismiss();
    } else if (!pointerDown) {
      cancelPending();
      gestureActive = false;
      touchClearance = 0;
      dismissed = false;
    }
  };
  const onResize = () => {
    // Android resizes the page as its keyboard opens or closes, so a long-press that
    // blurs a text field resizes it mid-gesture. A touch offer does not sit at the
    // selection, so the resize leaves nothing stale.
    if (touchGesture || touchOffer) return;
    dismiss();
  };
  const onFocusIn = (event: FocusEvent) => {
    if (isActionTarget(event.target)) cancel();
    else if (!pointerDown && getActionElement?.()) dismiss();
  };
  const onBlur = () => {
    // Focus inside the action element cancels the observer while its actions stay shown.
    const restore = (!dismissed && restorable) || Boolean(getActionElement?.());
    dismiss();
    restoreOnFocus = restore;
  };
  const onFocus = () => {
    if (!restoreOnFocus) return;
    restoreOnFocus = dismissed = false;
    schedule(0, releaseTouch, release, releaseTouchClearance);
  };
  const scrollMovesSelection = (scroller: Node) => {
    const selection = document.getSelection?.();
    if (!selection || selection.isCollapsed) return true;
    const range = selection.getRangeAt(0);
    const common = range.commonAncestorContainer;
    // A selection in a shadow tree is outside `element` here, so what moves it is unknown.
    if (!element.contains(common) || scroller.contains(common)) return true;
    if (!range.intersectsNode(scroller)) return false;
    // A triple-click range can end at offset 0 of the next block without selecting its text.
    const inside = range.cloneRange();
    if (!scroller.contains(range.startContainer)) inside.setStart(scroller, 0);
    if (!scroller.contains(range.endContainer)) inside.setEnd(scroller, scroller.childNodes.length);
    return inside.toString() !== "";
  };
  const onScroll = (event: Event) => {
    if (touchOffer) return;
    if (!scrollMovesSelection(event.target as Node)) return;
    cancelPending();
    release = null;
    releaseTouch = false;
    releaseTouchClearance = 0;
    // Autoscroll during a drag must not cancel that gesture's eventual release.
    if (!pointerDown) {
      if (restoreAfterScroll && !dismissed && restorable)
        schedule(SELECTION_SCROLL_SETTLE_MS, false, null, 0);
      else dismissed = true;
    }
    onDismiss("cancel");
  };

  /** Places the actions again when the page moved the selection without changing it. */
  const refresh = () => {
    if (isActionTarget(document.activeElement)) return;
    if (pointerDown || gestureActive) onDismiss("cancel");
    else if (!dismissed && timer === null && frame === null)
      schedule(0, releaseTouch, release, touchClearance);
  };

  document.addEventListener("pointerdown", onPointerDown, true);
  element.addEventListener("pointerdown", onSelectionStart);
  view.addEventListener("pointerup", onPointerUp);
  view.addEventListener("mouseup", onMouseUp);
  view.addEventListener("pointercancel", onPointerCancel);
  element.addEventListener("keydown", onKeyDown);
  document.addEventListener("keydown", onKeyDown);
  document.addEventListener("focusin", onFocusIn);
  element.addEventListener("contextmenu", onContextMenu, true);
  element.addEventListener("scroll", onScroll, true);
  view.addEventListener("blur", onBlur);
  view.addEventListener("focus", onFocus);
  view.addEventListener("resize", onResize);

  return {
    get pending() {
      return timer !== null || frame !== null;
    },
    cancel,
    refresh,
    selectionChanged() {
      if (isActionTarget(document.activeElement)) return;
      // iOS Safari reports the press on a handle but never its end. A tap would have collapsed the
      // selection.
      if (clearanceBeforePress > 0 && document.getSelection()?.isCollapsed === false) {
        pointerDown = gestureActive = dismissed = false;
        touchClearance = clearanceBeforePress;
        clearanceBeforePress = 0;
      }
      if (touchClearance > 0 && !dismissed && !isActionTarget(document.activeElement)) {
        // Native handle drags only deliver selectionchange. Wait for the range to settle.
        onDismiss("cancel");
        schedule(SELECTION_SCROLL_SETTLE_MS, true, null, touchClearance);
        return;
      }
      if (gestureActive) selectedDuringPress = true;
      if (touchGesture && !(gestureActive && touch && canHandleTouchSelection)) {
        // Browser-owned handles keep changing a touch selection; hide the actions
        // while they move and offer them once it settles.
        onDismiss("cancel");
        schedule(SELECTION_TOUCH_SETTLE_MS, true, null, 0);
        return;
      }
      refresh();
    },
    dispose() {
      cancel();
      document.removeEventListener("pointerdown", onPointerDown, true);
      element.removeEventListener("pointerdown", onSelectionStart);
      view.removeEventListener("pointerup", onPointerUp);
      view.removeEventListener("mouseup", onMouseUp);
      view.removeEventListener("pointercancel", onPointerCancel);
      element.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
      element.removeEventListener("contextmenu", onContextMenu, true);
      element.removeEventListener("scroll", onScroll, true);
      view.removeEventListener("blur", onBlur);
      view.removeEventListener("focus", onFocus);
      view.removeEventListener("resize", onResize);
    },
  };
}
