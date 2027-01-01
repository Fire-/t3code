import { CLEAR_SELECTION_METHOD, SELECTION_METHOD } from "./protocol.ts";

if (window.parent !== window || window.ReactNativeWebView) {
  let pending = 0;
  let shown = false;
  // Escape can come before the event that reports the selection it closed.
  let dismissed = null;
  function ends() {
    const selection = document.getSelection();
    return [
      selection?.anchorNode,
      selection?.anchorOffset,
      selection?.focusNode,
      selection?.focusOffset,
    ];
  }
  let touch = false;
  function report() {
    pending = 0;
    const current = ends();
    if (dismissed?.every((end, index) => end === current[index])) return;
    dismissed = null;
    const selection = document.getSelection();
    const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
    const text =
      range &&
      !document.activeElement?.matches("input,textarea") &&
      !document.activeElement?.isContentEditable
        ? selection.toString().trim().slice(0, 8001)
        : "";
    const rect = text ? range.getBoundingClientRect() : null;
    send(text, rect);
  }
  function send(text, rect, scrolled = false) {
    // The host keeps its menu open on other empty reports while the menu has the focus.
    shown = !!text || (shown && !scrolled);
    const message = {
      jsonrpc: "2.0",
      method: SELECTION_METHOD,
      params: {
        text,
        left: rect?.left ?? 0,
        right: rect?.right ?? 0,
        top: rect?.top ?? 0,
        bottom: rect?.bottom ?? 0,
        scrolled,
        touch,
      },
    };
    if (window.parent !== window) window.parent.postMessage(message, "*");
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
    else window.ReactNativeWebView.postMessage(JSON.stringify(message));
  }
  function dismiss(scrolled) {
    if (shown) send("", null, scrolled);
  }
  window.addEventListener(
    "pointerdown",
    (event) => {
      touch = event.pointerType !== "mouse";
    },
    true,
  );
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || event.data?.method !== CLEAR_SELECTION_METHOD) return;
    document.getSelection()?.removeAllRanges();
  });
  // Neither leaving the frame nor scrolling a nested panel changes the selected range.
  window.addEventListener("blur", () => dismiss(false));
  document.addEventListener(
    "scroll",
    () => {
      // A touch Cite in the app is docked, so the selection may move under it.
      if (!touch || window.ReactNativeWebView) dismiss(true);
    },
    true,
  );
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.isComposing) return;
      // Firefox reports Select All again when everything is already selected. A non-Latin layout
      // sends another letter with the same code.
      const selectAll = event.key.toLowerCase() === "a" || event.code === "KeyA";
      if ((event.ctrlKey || event.metaKey) && selectAll) dismissed = null;
      if (event.key !== "Escape") return;
      dismissed = ends();
      // A queued report would reopen the menu, since Escape leaves the text selected.
      cancelAnimationFrame(pending);
      pending = 0;
      dismiss(false);
    },
    true,
  );
  window.addEventListener("pointerdown", () => (dismissed = null), true);
  document.addEventListener("selectionchange", () => {
    pending ||= requestAnimationFrame(report);
  });
}
