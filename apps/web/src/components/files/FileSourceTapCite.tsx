import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useState, type ReactNode } from "react";

import type { DraftId } from "~/composerDraftStore";
import { cn } from "~/lib/utils";
import { TAP_CITE_OUTLINE_CLASS_NAME } from "../chat/tapCiteOutline";
import { FileCiteControls, useFileCite } from "./fileCiteControls";
import type { ReadOnlySourceQuoteSelection } from "./ReadOnlySourcePreview";

/** Cites the tapped line of a read-only source view while "Cite items" is on. */
export function FileSourceTapCite(props: {
  readonly tapCiteOn: boolean;
  /** The composer's touch dock, when it is visible beside the file. */
  readonly chipAnchor: HTMLElement | null;
  readonly filePath: string;
  readonly composerDraftTarget: ScopedThreadRef | DraftId;
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | undefined;
  readonly children: (
    onTapLine: ((line: ReadOnlySourceQuoteSelection | null) => void) | undefined,
  ) => ReactNode;
}) {
  const [dock, setDock] = useState<HTMLDivElement | null>(null);
  const cite = useFileCite(props);
  const citeLine = (line: ReadOnlySourceQuoteSelection | null) => {
    if (line === null) {
      cite.settleComment();
      return;
    }
    const { startLine, endLine, contents } = line;
    cite.citeTapped({ startLine, endLine, sourceText: contents, position: null });
  };
  return (
    <div
      data-file-tap-cite={props.tapCiteOn ? "true" : undefined}
      className="relative flex min-h-0 flex-1 flex-col"
    >
      {props.children(props.tapCiteOn ? citeLine : undefined)}
      {props.tapCiteOn ? (
        <div className={cn("pointer-events-none absolute inset-0", TAP_CITE_OUTLINE_CLASS_NAME)} />
      ) : null}
      <div
        data-file-cite-dock="true"
        className="@container pointer-events-none absolute inset-x-0 bottom-0 z-30 flex justify-center p-2"
      >
        <div ref={setDock} />
      </div>
      <FileCiteControls
        cite={cite}
        anchor={props.chipAnchor ?? dock}
        filePath={props.filePath}
        composerDraftTarget={props.composerDraftTarget}
        environmentId={props.environmentId}
        projectId={props.projectId}
        onCited={() => undefined}
        onDismiss={() => undefined}
      />
    </div>
  );
}
