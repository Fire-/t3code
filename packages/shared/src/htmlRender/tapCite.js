import { TAP_CITE_METHOD, TAP_CITE_MODE_METHOD } from "./protocol.ts";

const host = window.parent;
if (host !== window) {
  const PASSTHROUGH =
    "a, button, input, textarea, select, label, summary, img, video, audio, [role=button], [contenteditable]";
  const ITEM = "p, li, tr, h1, h2, h3, h4, h5, h6, dt, dd, blockquote, figcaption, caption, pre";
  const CONTEXT_LENGTH = 64;
  // One past the longest cite, so the app can tell that an item is too long.
  const MAX_TEXT_LENGTH = 8001;
  let on = false;

  /** Pages often lay text out in plain boxes, so the nearest box with text of its own counts. */
  function textBox(element) {
    for (let box = element; box && box !== document.body; box = box.parentElement) {
      if (getComputedStyle(box).display.startsWith("inline")) continue;
      if ([...box.childNodes].some((node) => node.nodeType === 3 && node.data.trim())) return box;
    }
    return null;
  }

  /** The item's text as a selection of it would read, so both kinds of cite match. */
  function read(range) {
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    const text = String(selection);
    selection.removeAllRanges();
    return text;
  }

  window.addEventListener("message", ({ source, data }) => {
    if (source !== host || data?.jsonrpc !== "2.0" || data.method !== TAP_CITE_MODE_METHOD) return;
    on = data.params?.on === true;
    // iOS sends clicks only from elements that look clickable.
    document.documentElement.style.cursor = on ? "pointer" : "";
  });

  window.addEventListener("click", (event) => {
    const { target } = event;
    if (!on || event.defaultPrevented || !(target instanceof Element)) return;
    // A long press selects text, which the app's Cite button offers instead.
    if (getSelection()?.isCollapsed === false || target.closest(PASSTHROUGH)) return;
    const item = target.closest(ITEM) ?? textBox(target);
    if (!item) return;
    const range = document.createRange();
    range.selectNodeContents(item);
    const nested =
      item.matches("li") && [...item.children].find((child) => child.matches("ul, ol"));
    if (nested) range.setEndBefore(nested);
    const text = read(range).trim();
    if (!text) return;
    const before = document.createRange();
    before.setStart(document.body, 0);
    before.setEnd(range.startContainer, range.startOffset);
    const after = document.createRange();
    after.setStart(range.endContainer, range.endOffset);
    after.setEnd(document.body, document.body.childNodes.length);
    host.postMessage(
      {
        jsonrpc: "2.0",
        method: TAP_CITE_METHOD,
        params: {
          text: text.slice(0, MAX_TEXT_LENGTH),
          before: String(before).slice(-CONTEXT_LENGTH),
          after: String(after).slice(0, CONTEXT_LENGTH),
        },
      },
      "*",
    );
  });
}
