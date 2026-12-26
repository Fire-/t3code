import { useEffect } from "react";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  decideFailedSendRestore,
  markFailedRunHandled,
  readFailedSendTracking,
  type FailedSendRestoreDecision,
} from "./failedSendRestore.logic";

/**
 * Watches the thread for a run this tab sent that the provider rejected before doing anything,
 * and hands it to `restore` once. `ready` is false while the thread cannot be rewound yet (a send
 * or rewind in flight, the environment away); the check waits instead of giving up.
 */
export function useFailedSendRestore(input: {
  readonly serverProjection: ThreadStructure | null;
  readonly ready: boolean;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly composerRef: ComposerHandleRef;
  readonly revertTurnCount: (messageId: MessageId) => number | undefined;
  readonly restore: (decision: FailedSendRestoreDecision) => Promise<void>;
}) {
  const { serverProjection, ready } = input;
  const check = useStableCallback((projection: ThreadStructure | null, canRestore: boolean) => {
    if (!canRestore || projection === null) return;
    const tracking = readFailedSendTracking();
    if (tracking.sentMessageIds.size === 0) return;
    const draft = useComposerDraftStore.getState().getComposerDraft(input.composerDraftTarget);
    const decision = decideFailedSendRestore({
      projection,
      ...tracking,
      revertTurnCount: input.revertTurnCount,
      draftAttachmentCount: (draft?.images.length ?? 0) + (draft?.files.length ?? 0),
      composerHasPendingAttachments: input.composerRef.current?.hasPendingAttachments() === true,
    });
    if (decision === null) return;
    markFailedRunHandled(decision.runId);
    void input.restore(decision);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reacts to a server-pushed run failure, which no handler in this tab sees; it rewinds the thread and toasts once per run
  useEffect(() => {
    check(serverProjection, ready);
  }, [serverProjection, ready, check]);
}
