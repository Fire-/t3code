import type { AssistantTextSelector } from "~/lib/assistantTextSelection";
import { captureRenderedTextSelection, captureTappedBlock } from "~/lib/assistantTextSelection";

import { resolveFileCiteLineRange } from "./fileMarkdownCite.logic";

export interface FileCiteSelection {
  /** 1-based, inclusive source lines the selection's blocks span. */
  readonly startLine: number;
  readonly endLine: number;
  /** The selected rendered text, with a little context around it. */
  readonly quote: AssistantTextSelector;
  /** The clamped selected range, for positioning the Cite popover. */
  readonly range: Range;
}

/** The nearest rendered block carrying source offsets, or null outside the offset-tagged tree. */
function findFileCiteSourceBlock(node: Node): HTMLElement | null {
  const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
  return element?.closest<HTMLElement>("[data-source-start]") ?? null;
}

/** The source lines and quote of a capture inside rendered file markdown. */
function resolveFileCiteCapture(
  container: HTMLElement,
  captured: { selector: AssistantTextSelector; range: Range } | null,
  sourceText: string,
  /** Where the cited source ends, when that is before the end of its block. */
  sourceEnd?: number,
): FileCiteSelection | null {
  if (captured === null) return null;
  const startBlock = findFileCiteSourceBlock(captured.range.startContainer);
  const endBlock = findFileCiteSourceBlock(captured.range.endContainer);
  if (
    startBlock === null ||
    endBlock === null ||
    !container.contains(startBlock) ||
    !container.contains(endBlock)
  ) {
    return null;
  }
  const lines = resolveFileCiteLineRange(
    sourceText,
    Number(startBlock.dataset.sourceStart),
    sourceEnd ?? Number(endBlock.dataset.sourceEnd),
  );
  if (lines === null) return null;
  return { ...lines, quote: captured.selector, range: captured.range };
}

/**
 * Captures a selection inside rendered file markdown as a cite: the source lines come from
 * the offset-tagged blocks the selection touches, the quote from the rendered text stream.
 */
export function captureFileCiteSelection(
  container: HTMLElement,
  selection: Selection | null,
  sourceText: string,
): FileCiteSelection | null {
  return resolveFileCiteCapture(
    container,
    captureRenderedTextSelection(container, selection),
    sourceText,
  );
}

/** The paragraph, heading, list item or table row a tap landed on, captured as a selection of it. */
export function captureFileCiteTap(
  container: HTMLElement,
  target: EventTarget | null,
  sourceText: string,
): FileCiteSelection | null {
  const tapped = captureTappedBlock(container, target, "p, li, tr, h1, h2, h3, h4, h5, h6");
  if (tapped === null) return null;
  // A list item's source runs on through its nested list, which the tap leaves out.
  const nestedStart = tapped.nestedList?.getAttribute("data-source-start");
  const nestedLine = nestedStart
    ? sourceText.lastIndexOf("\n", Number(nestedStart) - 1)
    : undefined;
  return resolveFileCiteCapture(container, tapped, sourceText, nestedLine);
}
