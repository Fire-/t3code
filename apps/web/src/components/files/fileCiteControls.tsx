import { ASSISTANT_CITATION_MAX_TEXT_LENGTH } from "@t3tools/contracts/assistantCitations";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react";
import { QuoteIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { createPortal } from "react-dom";

import { useComposerDraftStore, type DraftId } from "~/composerDraftStore";
import { useStableCallback } from "~/hooks/useStableCallback";
import { buildFileReviewComment, type ReviewCommentContext } from "~/reviewCommentContext";
import { cn } from "~/lib/utils";
import { DiffCommentAnnotation } from "../diffs/DiffCommentAnnotation";
import { Button } from "../ui/button";
import { formatFileCommentRange, nextFileCommentId } from "./fileCommentAnnotations";

// Upstream replaced the shared point model with measured toolbar placement when the timeline
// toolbar moved, and stopped tracking a pointer; this surface still anchors a chip and a form at
// a point, so it keeps the clamp it needs: just past the selection, inside the preview.
export type SelectionActionPoint = { x: number; y: number };

export function resolveSelectionActionPosition(options: {
  bounds: { left: number; top: number; width: number; height: number };
  selectionRect: { right: number; bottom: number } | null;
  viewport: { width: number; height: number };
}): SelectionActionPoint {
  const { bounds, selectionRect, viewport } = options;
  const preferred = {
    x: selectionRect?.right ?? bounds.left + bounds.width - 140,
    y: selectionRect ? selectionRect.bottom + 4 : bounds.top + 12,
  };
  return {
    x: Math.max(
      8,
      Math.min(Math.max(bounds.left, preferred.x), bounds.left + bounds.width, viewport.width - 8),
    ),
    y: Math.max(
      8,
      Math.min(Math.max(bounds.top, preferred.y), bounds.top + bounds.height, viewport.height - 8),
    ),
  };
}

export type FileCiteOffer = {
  /** 1-based, inclusive source lines the quote spans. */
  readonly startLine: number;
  readonly endLine: number;
  /** Unset for whole source lines, which need no quote inside them. */
  readonly quote?: { readonly text: string; readonly prefix: string; readonly suffix: string };
  /** Null for a touch offer, which shows as the docked chip. */
  readonly position: SelectionActionPoint | null;
  /** The file text the captured lines map to, kept so a rewrite cannot skew them. */
  readonly sourceText: string;
  /** The selection is not in the file's source, so it cannot be cited. */
  readonly notInSource?: true;
};

type OpenComment = {
  readonly comment: ReviewCommentContext;
  /** Null when the form docks where the touch chip was. */
  readonly position: SelectionActionPoint | null;
  /** Cited by a tap, so the next tap can take its place. */
  readonly tapped: boolean;
};

/**
 * The Cite offer and comment form state shared by every file surface that cites a selection;
 * each surface feeds it offers from its own kind of selection.
 */
export function useFileCite(target: {
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly filePath: string;
  /** The cite's section, when the quoted page is not a file comment's usual file. */
  readonly sectionTitle?: string | undefined;
}) {
  const [offer, setOffer] = useState<FileCiteOffer | null>(null);
  const [comment, setComment] = useState<OpenComment | null>(null);
  const [draftText, setDraftText] = useState("");
  const chipRef = useRef<HTMLButtonElement>(null);
  const popoverButtonRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLDivElement>(null);
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const removeReviewComment = useComposerDraftStore((store) => store.removeReviewComment);

  // Saves the typed text on the chip and closes the form, so a cite in progress is never lost.
  const settleComment = useStableCallback(() => {
    if (comment === null) return;
    addReviewComment(target.composerDraftTarget, { ...comment.comment, text: draftText.trim() });
    setComment(null);
  });

  /** Adds the offer's chip to the draft and opens its comment form. */
  const citeOffer = useStableCallback((open: FileCiteOffer, tapped: boolean) => {
    const next = buildFileReviewComment({
      id: nextFileCommentId(),
      filePath: target.filePath,
      startLine: open.startLine,
      endLine: open.endLine,
      text: "",
      contents: open.sourceText,
      ...(open.quote
        ? {
            quote: {
              exact: open.quote.text,
              prefix: open.quote.prefix,
              suffix: open.quote.suffix,
            },
          }
        : {}),
      sectionTitle: target.sectionTitle,
    });
    addReviewComment(target.composerDraftTarget, next);
    setOffer(null);
    setDraftText("");
    setComment({ comment: next, position: open.position, tapped });
  });

  /**
   * Cites what a tap landed on in "Cite items" mode. As in messages, it takes the place of a
   * tapped cite whose comment is still empty, and a typed comment is saved first.
   */
  const citeTapped = useStableCallback((tapped: FileCiteOffer) => {
    if (comment?.tapped && !draftText.trim()) {
      removeReviewComment(target.composerDraftTarget, comment.comment.id);
    } else {
      settleComment();
    }
    citeOffer(tapped, true);
  });

  const getActionElement = useStableCallback(
    () => formRef.current ?? chipRef.current ?? popoverButtonRef.current,
  );

  // A press outside the open form settles it: typed text saved, chip kept, form closed. One in a
  // tap-to-cite surface may be a scroll or the next cite, so that surface decides on the click.
  const settleOnOutsidePress = useStableCallback((event: PointerEvent) => {
    if (event.target instanceof Node && formRef.current?.contains(event.target)) return;
    if (event.target instanceof Element && event.target.closest("[data-file-tap-cite]")) return;
    settleComment();
  });
  const commentOpen = comment !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds a document pointerdown listener for the open form, so a press outside settles it
  useEffect(() => {
    if (!commentOpen) return;
    document.addEventListener("pointerdown", settleOnOutsidePress, true);
    return () => document.removeEventListener("pointerdown", settleOnOutsidePress, true);
  }, [commentOpen, settleOnOutsidePress]);

  return {
    offer,
    setOffer,
    comment,
    setComment,
    draftText,
    setDraftText,
    settleComment,
    citeOffer,
    citeTapped,
    getActionElement,
    refs: { chipRef, popoverButtonRef, popoverRef, formRef },
  };
}

export type FileCiteState = ReturnType<typeof useFileCite>;

/** Offers Cite for the current offer, then the comment form for the cite it made. */
export function FileCiteControls(props: {
  readonly cite: FileCiteState;
  /** Where the touch chip and its comment form dock: the composer dock, or the file surface. */
  readonly anchor: HTMLElement | null;
  /**
   * Lifts the docked touch chip clear of Chrome's bottom Touch to Search bar, which covers a
   * dock sitting at the viewport's bottom edge; the composer dock already sits clear of it.
   */
  readonly raiseTouchChip?: boolean | undefined;
  readonly filePath: string;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | undefined;
  /** Clears the selection the cite came from. */
  readonly onCited: () => void;
  /** Stops tracking the selection after Escape dismisses the offer. */
  readonly onDismiss: () => void;
}) {
  const { cite } = props;
  const { offer, comment, draftText } = cite;
  const { chipRef, popoverButtonRef, popoverRef, formRef } = cite.refs;
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const removeReviewComment = useComposerDraftStore((store) => store.removeReviewComment);
  const gt = useGT();

  // The Cite button clamps at the window edge; the comment form opens where the button was.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the popover and clamps its position inside the window before paint
  useLayoutEffect(() => {
    const popover = formRef.current ?? popoverRef.current;
    const position = comment?.position ?? offer?.position;
    if (!popover || !position) return;
    const rect = popover.getBoundingClientRect();
    popover.style.left = `${Math.max(8, Math.min(position.x, window.innerWidth - rect.width - 8))}px`;
    popover.style.top = `${Math.max(8, Math.min(position.y, window.innerHeight - rect.height - 8))}px`;
  });

  const citeOffer = (open: FileCiteOffer) => {
    cite.citeOffer(open, false);
    props.onCited();
  };

  const finishComment = (text: string) => {
    if (!comment) return;
    addReviewComment(props.composerDraftTarget, { ...comment.comment, text });
    cite.setComment(null);
  };

  // Escape keeps the chip and drops the typed text, unlike a press elsewhere, which saves it.
  const escapeComment = () => cite.setComment(null);

  const cancelComment = () => {
    if (!comment) return;
    removeReviewComment(props.composerDraftTarget, comment.comment.id);
    cite.setComment(null);
  };

  if (comment) {
    const rangeLabel = formatFileCommentRange(
      comment.comment.startIndex + 1,
      comment.comment.endIndex + 1,
    );
    const form = (
      <DiffCommentAnnotation
        environmentId={props.environmentId}
        projectId={props.projectId}
        ownerKey={JSON.stringify([props.composerDraftTarget, props.filePath, comment.comment.id])}
        kind="draft"
        allowEmpty
        // Focus would open the soft keyboard over the items still to tap.
        focusOnMount={!comment.tapped}
        rangeLabel={rangeLabel}
        text={draftText}
        onTextChange={cite.setDraftText}
        onComment={finishComment}
        onEscape={escapeComment}
        onCancel={cancelComment}
      />
    );
    if (comment.position === null) {
      return props.anchor === null
        ? null
        : createPortal(
            <div
              ref={formRef}
              className="pointer-events-auto w-[min(24rem,calc(100vw-2rem),100cqw)] rounded-lg border border-border/70 bg-background p-1 shadow-lg"
            >
              {/* A tap leaves nothing selected, and the chip can be hidden behind the file. */}
              {comment.tapped ? (
                <p className="truncate px-3 pt-1.5 text-xs text-muted-foreground" dir="auto">
                  <span className="me-1.5 font-mono">{rangeLabel}</span>
                  {comment.comment.quote?.exact ?? comment.comment.diff.trim()}
                </p>
              ) : null}
              {form}
            </div>,
            props.anchor,
          );
    }
    return createPortal(
      <div
        ref={formRef}
        className="fixed z-50 w-[min(24rem,calc(100vw-1rem))] rounded-lg border border-border/70 bg-background p-1 shadow-lg"
      >
        {form}
      </div>,
      document.body,
    );
  }

  if (!offer) return null;
  const tooLong = (offer.quote?.text.length ?? 0) > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const notInSource = !tooLong && offer.notInSource === true;
  const dismiss = () => {
    props.onDismiss();
    cite.setOffer(null);
  };
  const citeButton = (extraProps: Partial<ComponentProps<typeof Button>>) => (
    <Button
      type="button"
      size="xs"
      variant="glass"
      disabled={tooLong || notInSource}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => citeOffer(offer)}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
      {...extraProps}
    >
      <QuoteIcon aria-hidden="true" className="size-3.5" />
      {tooLong
        ? gt`Shorten selection`
        : notInSource
          ? gt`Not in the page source`
          : gt({ context: "verb, button that quotes the selected text" })`Cite`}
    </Button>
  );

  if (offer.position === null) {
    return props.anchor === null
      ? null
      : createPortal(
          <div
            className={cn(
              "flex w-full justify-center py-1.5",
              props.raiseTouchChip && "-translate-y-28",
            )}
          >
            {citeButton({
              ref: chipRef,
              "aria-label": tooLong
                ? gt`Selection is too long to cite`
                : notInSource
                  ? gt`Only text in the page source can be cited`
                  : gt`Cite selection`,
              className: "pointer-events-auto",
            })}
          </div>,
          props.anchor,
        );
  }
  return createPortal(
    <div ref={popoverRef} className="fixed z-50 max-w-[calc(100vw-1rem)]">
      {citeButton({
        ref: popoverButtonRef,
        "aria-label": tooLong
          ? gt`Selection is too long to cite`
          : notInSource
            ? gt`Only text in the page source can be cited`
            : gt`Cite selection in composer`,
      })}
    </div>,
    document.body,
  );
}
