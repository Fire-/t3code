import { type PointerEvent as ReactPointerEvent } from "react";
import { flushSync } from "react-dom";
import { type SensorProps } from "@dnd-kit/core";
import { getOwnerDocument, getWindow } from "@dnd-kit/utilities";
import { dismissContextMenu } from "../contextMenuFallback";
import { isPressMove } from "../lib/pressPointer";

type Options = {
  distance: number;
  /** The handle is `touch-none`: the browser never scrolls with a finger that starts there. */
  touchNone?: boolean;
  /**
   * Start only on a second move in a row past `distance`. In macOS fullscreen on a second display,
   * Electron follows a press near the top edge with one move far from the pointer (electron#55100).
   */
  ignoreLoneMove?: boolean;
  onAttach: (sensor: SidebarPointerSensor) => void;
  onFinish: (started: boolean) => void;
  /** Return true to claim the move and hide this position from sorting. */
  onMove?: (point: { x: number; y: number }) => boolean;
  /** Return true to consume the release and cancel sorting. */
  onDrop?: (point: { x: number; y: number }) => boolean;
  commitReleasePosition?: boolean;
};

// A touch press arms after this delay so a scroll-like touchmove aborts instead of dragging, and
// only an armed press blocks page scrolling; arming earlier would make the sidebar unscrollable.
const TOUCH_ARM_DELAY = 300;
const TOUCH_ABORT_DISTANCE = 8;
// Phone vibration motors need time to spin up, so pulses much shorter than this are not felt.
const TOUCH_ARM_VIBRATION = 40;
export class SidebarPointerSensor {
  static activators = [
    {
      eventName: "onPointerDown" as const,
      handler: ({ nativeEvent }: ReactPointerEvent) =>
        nativeEvent.isPrimary && nativeEvent.button === 0,
    },
  ];
  autoScrollEnabled = true;
  private phase: "pending" | "armed" | "dragging" | "finished" = "pending";
  private movesPastDistance = 0;
  private readonly touch: boolean;
  private readonly longPress: boolean;
  private armTimer: number | null = null;
  private menuOpened = false;
  private readonly pointer: PointerEvent;
  private readonly document: Document;
  private readonly window: Window;

  constructor(private readonly props: Omit<SensorProps<Options>, "activeNode" | "context">) {
    this.pointer = props.event as PointerEvent;
    this.touch = this.pointer.pointerType === "touch";
    this.longPress = this.touch && !props.options.touchNone;
    this.document = getOwnerDocument(this.pointer.target);
    this.window = getWindow(this.pointer.target);
    this.document.addEventListener("pointermove", this.move, { passive: false, capture: true });
    this.document.addEventListener("pointerup", this.end, { capture: true });
    this.document.addEventListener("pointercancel", this.pointerCancel, { capture: true });
    this.document.addEventListener("keydown", this.keydown, { capture: true });
    this.document.addEventListener("visibilitychange", this.visibilityChange);
    this.window.addEventListener("blur", this.cancel);
    this.window.addEventListener("pagehide", this.cancel);
    this.window.addEventListener("resize", this.cancel);
    this.document.addEventListener("dragstart", this.preventDefault);
    this.document.addEventListener("contextmenu", this.contextMenu, { capture: true });
    if (this.longPress) this.armTimer = this.window.setTimeout(this.arm, TOUCH_ARM_DELAY);
    props.options.onAttach(this);
    props.onPending(props.active, { distance: props.options.distance }, this.coordinates());
  }

  private coordinates = () => ({ x: this.pointer.clientX, y: this.pointer.clientY });
  private preventDefault = (event: Event) => event.preventDefault();
  private arm = () => {
    if (this.phase !== "pending") return;
    if (this.armTimer !== null) {
      this.window.clearTimeout(this.armTimer);
      this.armTimer = null;
    }
    this.phase = "armed";
    navigator.vibrate?.(TOUCH_ARM_VIBRATION);
    this.document.addEventListener("touchmove", this.blockTouchScroll, {
      passive: false,
      capture: true,
    });
  };
  // Armed and dragging touches must not hand the gesture to the browser's scroller, which would
  // pointercancel the drag; before arming the listener is absent so normal scrolling keeps working.
  private blockTouchScroll = (event: TouchEvent) => {
    if (event.cancelable) event.preventDefault();
  };
  // Android fires contextmenu near its long-press timeout: the row's thread menu opens over an
  // armed press, and moving afterwards dismisses the menu and becomes a drag, like an Android
  // launcher. A drag already in progress must not open the menu mid-gesture.
  private contextMenu = (event: Event) => {
    event.preventDefault();
    if (this.phase === "dragging") {
      event.stopPropagation();
      return;
    }
    if (this.touch) {
      this.arm();
      this.menuOpened = true;
    }
  };
  private clearClickSuppression = () => {
    this.document.removeEventListener("click", this.suppressClick, { capture: true });
    this.document.removeEventListener("pointerdown", this.clearClickSuppression, { capture: true });
  };
  private suppressClick = (event: MouseEvent) => {
    // Keyboard and assistive clicks have no click count; only the gesture's own click is dropped.
    if (event.detail === 0) return;
    event.stopPropagation();
    this.clearClickSuppression();
  };
  private clearSelection = () => this.document.getSelection()?.removeAllRanges();

  private move = (event: PointerEvent) => {
    if (this.phase === "finished" || !isPressMove(this.pointer, event)) return;
    const coordinates = { x: event.clientX, y: event.clientY };
    // Desktop can report release on the final move. A missed release must not apply a sweep.
    if ((event.buttons & 1) === 0) {
      if (this.phase !== "dragging" || this.props.options.commitReleasePosition)
        return this.end(event);
      this.props.options.onDrop?.(coordinates);
      return this.cancel();
    }
    if (this.phase === "pending" || this.phase === "armed") {
      const offset = {
        x: event.clientX - this.pointer.clientX,
        y: event.clientY - this.pointer.clientY,
      };
      const offsetDistance = Math.hypot(offset.x, offset.y);
      if (this.phase === "pending" && this.longPress) {
        if (offsetDistance > TOUCH_ABORT_DISTANCE) return this.finish(false);
        this.props.onPending(
          this.props.active,
          { distance: this.props.options.distance },
          this.coordinates(),
          offset,
        );
        return;
      }
      this.movesPastDistance =
        offsetDistance > this.props.options.distance ? this.movesPastDistance + 1 : 0;
      const starts = this.movesPastDistance > (this.props.options.ignoreLoneMove ? 1 : 0);
      if (!starts) {
        this.props.onPending(
          this.props.active,
          { distance: this.props.options.distance },
          this.coordinates(),
          offset,
        );
        return;
      }
      this.phase = "dragging";
      this.document.addEventListener("click", this.suppressClick, { capture: true });
      this.document.addEventListener("selectionchange", this.clearSelection);
      this.clearSelection();
      if (this.menuOpened) dismissContextMenu(false);
      this.props.onStart(this.coordinates());
    }
    if (this.phase === "dragging") {
      if (event.cancelable) event.preventDefault();
      if (this.props.options.onMove?.(coordinates) === true) return;
      this.props.onMove(coordinates);
    }
  };

  private end = (event: PointerEvent) => {
    if (event.pointerId !== this.pointer.pointerId) return;
    if (this.phase === "dragging") {
      const point = { x: event.clientX, y: event.clientY };
      if (this.props.options.onDrop?.(point)) return this.cancel();
      // A fast release can beat React's last pointermove commit. Measure the release before dnd-kit ends.
      if (this.props.options.commitReleasePosition) flushSync(() => this.props.onMove(point));
    }
    this.finish(false);
  };
  private pointerCancel = (event: PointerEvent) => {
    if (event.pointerId === this.pointer.pointerId) this.cancel();
  };
  private keydown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    // A cancelled drag claims the key. An open sheet's dismissal ignores preventDefault, so the key
    // must not reach it either.
    if (this.phase === "dragging") {
      event.preventDefault();
      event.stopPropagation();
    }
    this.cancel();
  };
  private visibilityChange = () => {
    if (this.document.hidden) this.cancel();
  };
  cancel = () => this.finish(true);

  private finish(cancelled: boolean) {
    if (this.phase === "finished") return;
    const aborted = this.phase !== "dragging";
    this.phase = "finished";
    if (this.armTimer !== null) {
      this.window.clearTimeout(this.armTimer);
      this.armTimer = null;
    }
    this.document.removeEventListener("pointermove", this.move, { capture: true });
    this.document.removeEventListener("pointerup", this.end, { capture: true });
    this.document.removeEventListener("pointercancel", this.pointerCancel, { capture: true });
    this.document.removeEventListener("keydown", this.keydown, { capture: true });
    this.document.removeEventListener("visibilitychange", this.visibilityChange);
    this.window.removeEventListener("blur", this.cancel);
    this.window.removeEventListener("pagehide", this.cancel);
    this.window.removeEventListener("resize", this.cancel);
    this.document.removeEventListener("dragstart", this.preventDefault);
    this.document.removeEventListener("contextmenu", this.contextMenu, { capture: true });
    this.document.removeEventListener("touchmove", this.blockTouchScroll, { capture: true });
    this.document.removeEventListener("selectionchange", this.clearSelection);
    // Suppress the eventual click after cancellation; a fresh pointerdown clears suppression after
    // out-of-document release.
    if (!aborted || cancelled) {
      this.document.addEventListener("click", this.suppressClick, { capture: true });
      this.document.addEventListener("pointerdown", this.clearClickSuppression, { capture: true });
    }
    try {
      // Release the preview before dnd-kit clears transforms; end/cancel events may be omitted before first
      // layout.
      this.props.options.onFinish(!aborted);
    } finally {
      if (aborted) this.props.onAbort(this.props.active);
      if (cancelled) this.props.onCancel();
      else this.props.onEnd();
    }
  }
}
