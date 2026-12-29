import {
  type AssistantCitation,
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
} from "@t3tools/contracts/assistantCitations";

import type { readHtmlRenderSelection } from "@t3tools/shared/htmlRender";
import { MARKDOWN_CHROME_SELECTOR, mathWrapperOf } from "@t3tools/shared/markdownClipboard";
import type { MouseEvent } from "react";

export {
  createAssistantTextSelector,
  findAssistantCitationText,
} from "@t3tools/shared/assistantCitations";
import {
  createAssistantTextSelector,
  findAssistantCitationText,
  splitsSurrogatePair,
  type AssistantTextSelector,
} from "@t3tools/shared/assistantCitations";
export type { AssistantTextSelector } from "@t3tools/shared/assistantCitations";

/** A quote in a sandboxed frame, whose text this page can place but not reach. */
type FrameQuote = { frame: HTMLIFrameElement; getBoundingClientRect: () => DOMRect };

export type AssistantCitationSourceAnchor = {
  source: HTMLElement;
  range: Range | FrameQuote;
  viewport: HTMLElement;
  /** Where Cite was clicked, relative to `source`. */
  clickedAt?: { x: number; y: number };
  /** The cited text sits in a sandboxed frame, so `range` covers the frame and is not painted. */
  textInFrame?: true;
};

/** Undefined for the full-screen preview, which is outside the timeline and closes on Cite. */
export function frameCitationSourceAnchor(
  frame: HTMLIFrameElement,
  selection: NonNullable<ReturnType<typeof readHtmlRenderSelection>>,
): AssistantCitationSourceAnchor | undefined {
  const source = frame.closest<HTMLElement>("[data-assistant-citation-source]");
  const viewport = source?.closest<HTMLElement>("[data-assistant-citation-viewport]");
  if (!source || !viewport) return undefined;
  const { left, right, top, bottom } = selection;
  const getBoundingClientRect = () => {
    const box = frame.getBoundingClientRect();
    return new DOMRect(box.left + left, box.top + top, (right ?? box.width) - left, bottom - top);
  };
  return { source, viewport, range: { frame, getBoundingClientRect } };
}

/** Keyboard activation reports detail 0. Keep the editor clear of a tapping finger. */
export function withCiteClick(
  anchor: AssistantCitationSourceAnchor,
  event: MouseEvent<HTMLButtonElement>,
): AssistantCitationSourceAnchor {
  if (
    event.detail === 0 ||
    ("pointerType" in event.nativeEvent && event.nativeEvent.pointerType === "touch")
  ) {
    return anchor;
  }
  const source = anchor.source.getBoundingClientRect();
  return {
    ...anchor,
    clickedAt: { x: event.clientX - source.left, y: event.clientY - source.top },
  };
}

export function findAssistantCitationSourceAnchor(
  document: Document,
  citation: AssistantCitation,
): AssistantCitationSourceAnchor | null {
  const source = [
    ...document.querySelectorAll<HTMLElement>("[data-assistant-citation-source]"),
  ].find(
    (element) =>
      element.dataset.assistantCitationSource === citation.messageId &&
      element.dataset.assistantCitationEnvironment === citation.environmentId &&
      element.dataset.assistantCitationThread === citation.threadId,
  );
  const viewport = source?.closest<HTMLElement>("[data-assistant-citation-viewport]");
  if (!source || !viewport) return null;
  const range = resolveAssistantCitationRange(source, citation);
  return range ? { source, range, viewport } : null;
}

/** A user message marks its citation source, so quotes from it record the user as author. */
export function citationSourceAuthor(source: HTMLElement): Pick<AssistantCitation, "author"> {
  return source.dataset.assistantCitationAuthor === "user" ? { author: "user" } : {};
}

const CONTROL_SELECTOR = "button, input, textarea, select, [role=button], [contenteditable]";
// Quote cards inside a user message show someone else's words, so a quote of it leaves them out.
const EXCLUDED_SELECTOR = `${CONTROL_SELECTOR}, ${MARKDOWN_CHROME_SELECTOR}, [data-citation-excluded], [hidden], [aria-hidden=true], script, style, template, noscript, svg`;
const BLOCK_SELECTOR =
  "address, article, aside, blockquote, dd, div, dl, dt, figcaption, figure, footer, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, table, td, th, tr, ul";

/** A text node, or a whole rendered formula standing for its TeX. */
type TextChunk = { node: Text | Element; start: number; end: number };

const isText = (node: Node): node is Text => node.nodeType === 3;

function readAssistantText(root: HTMLElement) {
  const parts: string[] = [];
  const chunks: TextChunk[] = [];
  let length = 0;
  let separator = false;

  const append = (node: Text | Element, text: string) => {
    if (separator && length > 0) {
      parts.push("\n");
      length += 1;
    }
    separator = false;
    chunks.push({ node, start: length, end: length + text.length });
    parts.push(text);
    length += text.length;
  };

  const visit = (node: Node) => {
    if (node.nodeType === 3) {
      const text = node as Text;
      if (text.length > 0) append(text, text.data);
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    if (element.matches(EXCLUDED_SELECTOR)) return;
    const block = element.matches(BLOCK_SELECTOR);
    if (block || element.tagName === "BR") separator = true;
    if (element.matches("[data-markdown-math]")) {
      append(element, element.getAttribute("data-markdown-copy")?.trim() ?? "");
    } else {
      for (const child of element.childNodes) visit(child);
    }
    if (block) separator = true;
  };

  visit(root);
  return { text: parts.join(""), chunks };
}

function excludedAncestor(node: Node): Element | null {
  const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
  return element?.closest(EXCLUDED_SELECTOR) ?? null;
}

function isUsableRange(root: HTMLElement, range: Range): boolean {
  if (
    range.collapsed ||
    !root.contains(range.startContainer) ||
    !root.contains(range.endContainer) ||
    excludedAncestor(range.startContainer) !== null ||
    excludedAncestor(range.endContainer) !== null
  ) {
    return false;
  }
  return true;
}

function isUnselectable(text: Text): boolean {
  const element = mathWrapperOf(text.parentElement) ?? text.parentElement;
  if (element?.closest(`${MARKDOWN_CHROME_SELECTOR}, [data-citation-excluded]`)) return true;
  const view = element?.ownerDocument?.defaultView;
  return !!element && !!view && view.getComputedStyle(element).userSelect === "none";
}

function selectedTextBoundary(
  range: Range,
  node: Node,
  last: boolean,
  trim = false,
): { text: Text; offset: number } | null {
  if (!range.intersectsNode(node)) return null;
  if (node.nodeType === 3) {
    const text = node as Text;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : text.length;
    // Triple-click ranges include unselected text from unselectable rows and the next response.
    if (start >= end || isUnselectable(text)) return null;
    if (!trim) return { text, offset: last ? end : start };
    const slice = text.data.slice(start, end);
    if (last) {
      const trimmed = slice.trimEnd();
      return trimmed.length > 0 ? { text, offset: start + trimmed.length } : null;
    }
    const trimmed = slice.trimStart();
    return trimmed.length > 0 ? { text, offset: end - trimmed.length } : null;
  }
  for (
    let child = last ? node.lastChild : node.firstChild;
    child !== null;
    child = last ? child.previousSibling : child.nextSibling
  ) {
    const boundary = selectedTextBoundary(range, child, last, trim);
    if (boundary !== null) return boundary;
  }
  return null;
}

/**
 * The selected rendered text of `source` as a quote selector, with the range clamped to the
 * text actually selected. Selections can end at the next block's offset 0 or a parent
 * boundary, so the boundaries are validated against the selected text, not that empty
 * endpoint. An endpoint inside a formula's glyphs takes in the whole formula.
 */
export function captureRenderedTextSelection(
  source: HTMLElement,
  selection: Selection | null,
): { selector: AssistantTextSelector; range: Range } | null {
  if (selection === null || selection.isCollapsed || selection.rangeCount !== 1) return null;
  return captureRenderedTextRange(source, selection.getRangeAt(0));
}

function captureRenderedTextRange(
  source: HTMLElement,
  selected: Range,
  trim = false,
): { selector: AssistantTextSelector; range: Range } | null {
  const range = selected.cloneRange();
  const first = selectedTextBoundary(range, range.commonAncestorContainer, false, trim);
  const last = selectedTextBoundary(range, range.commonAncestorContainer, true, trim);
  if (first === null || last === null) return null;

  const startFormula = mathWrapperOf(first.text.parentElement);
  const endFormula = mathWrapperOf(last.text.parentElement);
  if (startFormula) range.setStartBefore(startFormula);
  else range.setStart(first.text, first.offset);
  if (endFormula) range.setEndAfter(endFormula);
  else range.setEnd(last.text, last.offset);
  if (!isUsableRange(source, range)) return null;

  const stream = readAssistantText(source);
  let rawStart: number | null = null;
  let rawEnd = 0;
  for (const chunk of stream.chunks) {
    if (!range.intersectsNode(chunk.node)) continue;
    const start = range.startContainer === chunk.node ? range.startOffset : 0;
    const end = range.endContainer === chunk.node ? range.endOffset : chunk.end - chunk.start;
    if (start === end) continue;
    rawStart ??= chunk.start + start;
    rawEnd = chunk.start + end;
  }
  if (rawStart === null) return null;
  const selector = createAssistantTextSelector(stream.text, rawStart, rawEnd);
  return selector === null ? null : { selector, range };
}

export function captureAssistantTextSelection(
  viewport: HTMLElement,
  selection: Selection | null,
): { source: HTMLElement; selector: AssistantTextSelector; range: Range } | null {
  if (selection === null || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const probe = selection.getRangeAt(0);
  const first = selectedTextBoundary(probe, probe.commonAncestorContainer, false);
  if (first === null) return null;
  const source = first.text.parentElement?.closest<HTMLElement>("[data-assistant-citation-source]");
  if (!source || !viewport.contains(source)) return null;
  const captured = captureRenderedTextSelection(source, selection);
  return captured === null ? null : { source, ...captured };
}

const TAP_CITE_PASSTHROUGH_SELECTOR = `a, code, pre, summary, label, ${CONTROL_SELECTOR}`;

/** Where a tap landed, in viewport coordinates. */
export type TapPoint = { readonly x: number; readonly y: number };

type Caret = { readonly node: Node; readonly offset: number };

// A user message keeps its line breaks, and a quote card sits on lines of its own.
const LINE_BOUNDARY_SELECTOR = "br, [data-citation-card]";

function caretFromPoint(document: Document, point: TapPoint): Caret | null {
  if (typeof document.caretPositionFromPoint === "function") {
    const position = document.caretPositionFromPoint(point.x, point.y);
    return position && { node: position.offsetNode, offset: position.offset };
  }
  const range = document.caretRangeFromPoint(point.x, point.y);
  return range && { node: range.startContainer, offset: range.startOffset };
}

/** The line of `extent` the caret is on, or null when the caret is outside it or on a card. */
function lineAroundCaret(item: Element, extent: Range, caret: Caret): Range | null {
  if (!extent.isPointInRange(caret.node, caret.offset)) return null;
  const caretElement = caret.node instanceof Element ? caret.node : caret.node.parentElement;
  const boundary = caretElement?.closest(LINE_BOUNDARY_SELECTOR);
  if (boundary && item.contains(boundary)) return null;
  const at = item.ownerDocument.createRange();
  at.setStart(caret.node, caret.offset);
  const line = extent.cloneRange();
  let ended = false;
  const delimiter = (node: Node, before: number, after: number) => {
    if (at.comparePoint(node, after) <= 0) line.setStart(node, after);
    else if (at.comparePoint(node, before) >= 0) {
      line.setEnd(node, before);
      ended = true;
    }
  };
  const visit = (parent: Node) => {
    for (let index = 0; index < parent.childNodes.length && !ended; index += 1) {
      const child = parent.childNodes[index]!;
      if (!extent.intersectsNode(child)) continue;
      if (isText(child)) {
        for (const match of child.data.matchAll(/\n/g)) {
          delimiter(child, match.index, match.index + 1);
          if (ended) return;
        }
      } else if (child instanceof Element && child.matches(LINE_BOUNDARY_SELECTOR)) {
        delimiter(parent, index, index + 1);
      } else {
        visit(child);
      }
    }
  };
  visit(item);
  return line;
}

/**
 * The nearest block under `target` matching `items`, captured as if it were selected. Taps on
 * links, code and controls belong to them. A list item leaves out its nested list.
 */
export function captureTappedBlock(
  source: HTMLElement,
  target: EventTarget | null,
  items: string,
  narrow?: (block: Element, extent: Range) => Range | null,
): { selector: AssistantTextSelector; range: Range; nestedList: Element | undefined } | null {
  if (!(target instanceof Element) || target.closest(TAP_CITE_PASSTHROUGH_SELECTOR)) return null;
  const block = target.closest(items);
  if (!block || !source.contains(block)) return null;
  const range = block.ownerDocument.createRange();
  range.selectNodeContents(block);
  const nestedList =
    block.tagName === "LI"
      ? Array.from(block.children).find((child) => child.matches("ul, ol"))
      : undefined;
  if (nestedList) range.setEndBefore(nestedList);
  const captured = captureRenderedTextRange(source, narrow?.(block, range) ?? range, true);
  return captured === null ? null : { ...captured, nestedList };
}

/**
 * The paragraph or list item a tap landed on, captured as if it were selected. In the user's own
 * message a tap takes just the line under `point`, and a citation's comment is an item of its own.
 */
export function captureTappedAssistantBlock(
  target: EventTarget | null,
  point?: TapPoint,
): { source: HTMLElement; selector: AssistantTextSelector; range: Range } | null {
  if (!(target instanceof Element)) return null;
  const source = target.closest<HTMLElement>("[data-assistant-citation-source]");
  if (!source) return null;
  const ownWords = citationSourceAuthor(source).author === "user";
  const captured = captureTappedBlock(
    source,
    target,
    ownWords ? "[data-citation-comment], li, p" : "li, p",
    (block, extent) => {
      const caret = ownWords && point ? caretFromPoint(block.ownerDocument, point) : null;
      return caret && lineAroundCaret(block, extent, caret);
    },
  );
  return captured && { source, selector: captured.selector, range: captured.range };
}
/** What a tap cites in a response in "Cite items" mode, or null where the tap cites nothing. */
export function captureTapCiteItem(
  target: EventTarget | null,
  point?: TapPoint,
): ReturnType<typeof captureTappedAssistantBlock> {
  if (!(target instanceof Element) || !target.closest('[data-tap-cite="true"]')) return null;
  const tapped = captureTappedAssistantBlock(target, point);
  return tapped && tapped.selector.text.length <= ASSISTANT_CITATION_MAX_TEXT_LENGTH
    ? tapped
    : null;
}

/** How much of a response a reply carries: enough to recognise it, not to resend it. */
const RESPONSE_OPENING_LENGTH = 300;

/** The opening of a response. Falls back to the raw text when the source is virtualized away or
 * renders no text, as in an image-only response. */
export function captureAssistantMessageOpening(
  source: HTMLElement | null,
  fallbackText: string,
): AssistantTextSelector | null {
  const rendered = source ? readAssistantText(source).text : "";
  const text = rendered.trim() ? rendered : fallbackText;
  const rawStart = text.length - text.trimStart().length;
  let rawEnd = Math.min(text.trimEnd().length, rawStart + RESPONSE_OPENING_LENGTH);
  if (splitsSurrogatePair(text, rawEnd)) rawEnd -= 1;
  return createAssistantTextSelector(text, rawStart, rawEnd);
}

function rawTextOffset(text: string, normalizedOffset: number): number {
  let offset = 0;
  for (const match of text.matchAll(/\s+|\S+/g)) {
    const whitespace = /\s/.test(match[0][0]!);
    const length = whitespace ? 1 : match[0].length;
    if (normalizedOffset <= offset + length) {
      return (
        match.index +
        (whitespace && normalizedOffset > offset ? match[0].length : normalizedOffset - offset)
      );
    }
    offset += length;
  }
  return text.length;
}

export function resolveAssistantCitationRange(
  root: HTMLElement,
  selector: AssistantTextSelector,
): Range | null {
  if (excludedAncestor(root) !== null) return null;
  const stream = readAssistantText(root);
  const match = findAssistantCitationText(stream.text, selector);
  if (match === null) return null;

  const start = rawTextOffset(stream.text, match.start);
  const end = rawTextOffset(stream.text, match.end);
  const first = stream.chunks.find((chunk) => chunk.end > start);
  const last = stream.chunks.findLast((chunk) => chunk.start < end);
  if (first === undefined || last === undefined) return null;

  const range = root.ownerDocument.createRange();
  // A match that touches a formula covers the formula as rendered.
  if (isText(first.node)) range.setStart(first.node, Math.max(0, start - first.start));
  else range.setStartBefore(first.node);
  if (isText(last.node)) range.setEnd(last.node, Math.min(last.node.length, end - last.start));
  else range.setEndAfter(last.node);
  return isUsableRange(root, range) ? range : null;
}
