import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect, useRef } from "react";

import type { DraftId } from "~/composerDraftStore";
import { useStableCallback } from "~/hooks/useStableCallback";
import {
  isSelectionRectVisible,
  observeSelectionActions,
  type SelectionPoint,
} from "~/lib/selectionActions";
import { FileCiteControls, resolveSelectionActionPosition, useFileCite } from "./fileCiteControls";
import { captureFileCiteSelection } from "./fileMarkdownCiteSelection";

/**
 * Offers Cite over text selected in rendered file markdown; citing lands a file comment chip
 * in the composer draft, with the source lines and the quoted rendered text.
 */
export function FileMarkdownCite(props: {
  /** The scrolling viewport, observed for gestures and used as the visibility clip. */
  readonly viewport: HTMLElement | null;
  /** The rendered markdown, the only text a selection can cite. */
  readonly content: HTMLElement | null;
  /** Where the touch chip and its comment form dock: the composer dock, or the file surface. */
  readonly anchor: HTMLElement | null;
  /**
   * Lifts the docked touch chip clear of Chrome's bottom Touch to Search bar, which covers a
   * dock sitting at the viewport's bottom edge; the composer dock already sits clear of it.
   */
  readonly raiseTouchChip?: boolean | undefined;
  readonly filePath: string;
  readonly sourceText: string;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | undefined;
}) {
  const cite = useFileCite({ composerDraftTarget: props.composerDraftTarget });
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);

  // File cites place themselves from the selection rect, so the release point is not used here.
  const update = useStableCallback((_release: SelectionPoint | null, touch: boolean) => {
    const viewport = props.viewport;
    const content = props.content;
    if (!viewport || !content) return;
    // A new selection settles any open form first, then offers Cite for itself.
    cite.settleComment();
    const sourceText = props.sourceText;
    const captured = captureFileCiteSelection(content, window.getSelection(), sourceText);
    if (
      captured === null ||
      !isSelectionRectVisible(captured.range.getBoundingClientRect(), [
        viewport.getBoundingClientRect(),
      ])
    ) {
      cite.setOffer(null);
      return;
    }
    const rects = captured.range.getClientRects();
    cite.setOffer({
      startLine: captured.startLine,
      endLine: captured.endLine,
      quote: captured.quote,
      sourceText,
      // A touch offer is the docked chip: Android's own menu floats over the selection and
      // its end handle sits right under it.
      position: touch
        ? null
        : resolveSelectionActionPosition({
            bounds: viewport.getBoundingClientRect(),
            selectionRect: rects.item(rects.length - 1) ?? captured.range.getBoundingClientRect(),
            viewport: { width: window.innerWidth, height: window.innerHeight },
          }),
    });
  });

  const { getActionElement, setOffer } = cite;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and pointer gestures to track text selections in the preview
  useEffect(() => {
    const viewport = props.viewport;
    if (!viewport) return;
    const actions = observeSelectionActions({
      element: viewport,
      getActionElement,
      restoreAfterScroll: true,
      onSelection: update,
      onDismiss: () => setOffer(null),
    });
    actionsRef.current = actions;
    document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [getActionElement, props.viewport, setOffer, update]);

  if (!props.viewport || !props.content) return null;

  return (
    <FileCiteControls
      cite={cite}
      anchor={props.anchor}
      raiseTouchChip={props.raiseTouchChip}
      filePath={props.filePath}
      composerDraftTarget={props.composerDraftTarget}
      environmentId={props.environmentId}
      projectId={props.projectId}
      onCited={() => {
        window.getSelection()?.removeAllRanges();
        actionsRef.current?.cancel();
      }}
      onDismiss={() => actionsRef.current?.cancel()}
    />
  );
}
