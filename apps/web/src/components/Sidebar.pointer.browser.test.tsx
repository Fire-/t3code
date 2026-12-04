import type { SensorProps } from "@dnd-kit/core";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  dismissContextMenu,
  isContextMenuOpen,
  showContextMenuFallback,
} from "../contextMenuFallback";
import { fakeTimers } from "../../test/render";
import { SidebarPointerSensor } from "./Sidebar.pointer";

const sensors: SidebarPointerSensor[] = [];

function pointer(type: string, values: PointerEventInit = {}) {
  return new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    clientX: 10,
    clientY: 10,
    buttons: 1,
    ...values,
  });
}

function gesture(
  extraOptions: Partial<ConstructorParameters<typeof SidebarPointerSensor>[0]["options"]> = {},
  eventInit: PointerEventInit = {},
) {
  const callbacks = {
    onStart: vi.fn(),
    onMove: vi.fn(),
    onEnd: vi.fn(),
    onCancel: vi.fn(),
    onAbort: vi.fn(),
    onPending: vi.fn(),
  };
  const onFinish = vi.fn();
  const props = {
    active: "thread",
    event: pointer("pointerdown", eventInit),
    options: { distance: 6, onAttach: vi.fn(), onFinish, ...extraOptions },
    ...callbacks,
  } as unknown as SensorProps<ConstructorParameters<typeof SidebarPointerSensor>[0]["options"]>;
  const sensor = new SidebarPointerSensor(props);
  sensors.push(sensor);
  return { sensor, onFinish, ...callbacks };
}

function setup() {
  const stack = new DisposableStack();
  stack.use(fakeTimers());
  stack.defer(() => {
    for (const sensor of sensors.splice(0)) sensor.cancel();
    // Cancelled sensors keep suppressing clicks on the shared document until the next press.
    document.dispatchEvent(pointer("pointerdown"));
    vi.runAllTimers();
  });
  return stack;
}

describe("sidebar touch long press", () => {
  function touchPointer(type: string, values: PointerEventInit = {}) {
    return pointer(type, { pointerType: "touch", ...values });
  }

  function touchmove() {
    const event = new TouchEvent("touchmove", { bubbles: true, cancelable: true });
    document.body.dispatchEvent(event);
    return event;
  }

  it("aborts a touch press that scrolls away before arming", () => {
    using _environment = setup();
    const press = gesture({}, { pointerType: "touch" });
    touchmove();
    document.dispatchEvent(touchPointer("pointermove", { clientX: 30 }));

    expect(press.onStart).not.toHaveBeenCalled();
    expect(press.onAbort).toHaveBeenCalledOnce();
    expect(press.onFinish).toHaveBeenCalledExactlyOnceWith(false);
    expect(press.onCancel).not.toHaveBeenCalled();
  });

  it("starts a touch drag on the first move after arming and blocks scrolling", () => {
    using environment = setup();
    const vibrate = vi.spyOn(navigator, "vibrate").mockReturnValue(true);
    environment.defer(() => vibrate.mockRestore());
    const drag = gesture({}, { pointerType: "touch" });
    expect(touchmove().defaultPrevented).toBe(false);
    expect(vibrate).not.toHaveBeenCalled();

    vi.advanceTimersByTime(300);
    expect(touchmove().defaultPrevented).toBe(true);
    expect(vibrate).toHaveBeenCalledExactlyOnceWith(40);

    document.dispatchEvent(touchPointer("pointermove", { clientX: 30 }));
    expect(drag.onStart).toHaveBeenCalledOnce();
    expect(touchmove().defaultPrevented).toBe(true);
  });

  it("opens the thread menu from an armed press and closes it when a drag starts", () => {
    using environment = setup();
    environment.defer(() => dismissContextMenu());
    const drag = gesture({}, { pointerType: "touch" });
    vi.advanceTimersByTime(300);

    const row = document.createElement("div");
    document.body.append(row);
    const onRowContextMenu = vi.fn(() => {
      void showContextMenuFallback([{ id: "a", label: "A" }]);
    });
    row.addEventListener("contextmenu", onRowContextMenu);
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));

    expect(onRowContextMenu).toHaveBeenCalledOnce();
    expect(drag.onFinish).not.toHaveBeenCalled();
    expect(isContextMenuOpen()).toBe(true);

    document.dispatchEvent(touchPointer("pointermove", { clientX: 30 }));
    expect(drag.onStart).toHaveBeenCalledOnce();
    expect(isContextMenuOpen()).toBe(false);
  });

  it("arms a pending touch press when contextmenu arrives early", () => {
    using _environment = setup();
    const drag = gesture({}, { pointerType: "touch" });
    document.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));

    expect(touchmove().defaultPrevented).toBe(true);
    document.dispatchEvent(touchPointer("pointermove", { clientX: 30 }));
    expect(drag.onStart).toHaveBeenCalledOnce();
  });

  it("keeps the thread menu open when an armed press releases without dragging", () => {
    using environment = setup();
    environment.defer(() => dismissContextMenu());
    const press = gesture({}, { pointerType: "touch" });
    vi.advanceTimersByTime(300);

    const row = document.createElement("div");
    document.body.append(row);
    row.addEventListener("contextmenu", () => {
      void showContextMenuFallback([{ id: "a", label: "A" }]);
    });
    row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    expect(isContextMenuOpen()).toBe(true);

    document.dispatchEvent(touchPointer("pointerup"));
    expect(press.onStart).not.toHaveBeenCalled();
    expect(press.onFinish).toHaveBeenCalledExactlyOnceWith(false);
    expect(isContextMenuOpen()).toBe(true);
  });

  it("keeps contextmenu from the row while a touch drag is active", () => {
    using _environment = setup();
    const drag = gesture({}, { pointerType: "touch" });
    vi.advanceTimersByTime(300);
    document.dispatchEvent(touchPointer("pointermove", { clientX: 30 }));
    expect(drag.onStart).toHaveBeenCalledOnce();

    const row = document.createElement("div");
    document.body.append(row);
    const onRowContextMenu = vi.fn();
    row.addEventListener("contextmenu", onRowContextMenu);
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    row.dispatchEvent(event);
    row.remove();

    expect(onRowContextMenu).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
    expect(drag.onCancel).not.toHaveBeenCalled();
  });

  it("starts a mouse drag at once without arming", () => {
    using _environment = setup();
    const drag = gesture();
    document.dispatchEvent(pointer("pointermove", { clientX: 20 }));

    expect(drag.onStart).toHaveBeenCalledOnce();
    expect(drag.onAbort).not.toHaveBeenCalled();
  });
});

describe("sidebar pointer lifecycle", () => {
  it("drops context when a zero-button move precedes pointerup", () => {
    using _environment = setup();
    const onDrop = vi.fn((point: { x: number; y: number }) => point.x > 50);
    const drag = gesture({ onMove: (point) => point.x > 50, onDrop });
    document.dispatchEvent(pointer("pointermove", { clientY: 20 }));
    document.dispatchEvent(pointer("pointermove", { clientX: 90, clientY: 30 }));

    // Native desktop releases can report the released button on the final move.
    document.dispatchEvent(pointer("pointermove", { buttons: 0, clientX: 94, clientY: 32 }));
    document.dispatchEvent(pointer("pointerup", { buttons: 0, clientX: 94, clientY: 32 }));
    document.dispatchEvent(pointer("pointermove", { buttons: 0, clientX: 100, clientY: 40 }));

    expect(onDrop).toHaveBeenCalledExactlyOnceWith({ x: 94, y: 32 });
    expect(drag.onCancel).toHaveBeenCalledOnce();
    expect(drag.onEnd).not.toHaveBeenCalled();
    expect(drag.onFinish).toHaveBeenCalledExactlyOnceWith(true);
  });

  // regression: #22058 a press that never became a drag must keep its click
  it("keeps the click when a zero-button move precedes pointerup before activation", () => {
    using _environment = setup();
    const press = gesture();
    document.dispatchEvent(pointer("pointermove", { clientX: 11 }));
    document.dispatchEvent(pointer("pointermove", { buttons: 0, clientX: 12 }));
    document.dispatchEvent(pointer("pointerup", { buttons: 0, clientX: 12 }));
    const onClick = vi.fn();
    document.body.addEventListener("click", onClick);
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    document.body.removeEventListener("click", onClick);

    expect(press.onCancel).not.toHaveBeenCalled();
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("claims Escape only when it cancels an active drag", () => {
    using _environment = setup();
    const escape = () =>
      new KeyboardEvent("keydown", { code: "CapsLock", key: "Escape", cancelable: true });

    const press = gesture();
    const pendingEscape = escape();
    document.dispatchEvent(pendingEscape);
    expect(pendingEscape.defaultPrevented).toBe(false);
    expect(press.onCancel).toHaveBeenCalledOnce();

    const drag = gesture();
    document.dispatchEvent(pointer("pointermove", { clientX: 90 }));
    const dragEscape = escape();
    document.dispatchEvent(dragEscape);
    expect(dragEscape.defaultPrevented).toBe(true);
    expect(drag.onCancel).toHaveBeenCalledOnce();
    expect(drag.onFinish).toHaveBeenCalledExactlyOnceWith(true);

    const afterEscape = escape();
    document.dispatchEvent(afterEscape);
    expect(afterEscape.defaultPrevented).toBe(false);
  });

  // regression: #17373 a zero-button release outside a drop target must cancel, not reorder
  it("cancels a missed sidebar release without committing a reorder", () => {
    using _environment = setup();
    const onDrop = vi.fn((point: { x: number; y: number }) => point.x > 50);
    const drag = gesture({ onMove: (point) => point.x > 50, onDrop });
    document.dispatchEvent(pointer("pointermove", { clientX: 90, clientY: 30 }));
    document.dispatchEvent(pointer("pointermove", { buttons: 0, clientX: 30, clientY: 40 }));
    document.dispatchEvent(pointer("pointerup", { buttons: 0, clientX: 30, clientY: 40 }));

    expect(onDrop).toHaveBeenCalledExactlyOnceWith({ x: 30, y: 40 });
    expect(drag.onCancel).toHaveBeenCalledOnce();
    expect(drag.onEnd).not.toHaveBeenCalled();
    expect(drag.onFinish).toHaveBeenCalledExactlyOnceWith(true);
  });
});
