import * as DateTime from "effect/DateTime";
import { msg, part, plural, useMessages } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import type { EnvironmentThreadShell, ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { ComposerThreadTarget } from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import type { SessionPhase } from "../../types";
import { useStableCallback } from "../../hooks/useStableCallback";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, MessageId, ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { readLocalApi } from "../../localApi";
import { findRevertCheckpoint } from "@t3tools/client-runtime/state/thread-checkpoints";
import { type ChatMessage } from "../../types";
import { newThreadId } from "~/lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useComposerDraftStore } from "../../composerDraftStore";
import { threadEnvironment } from "../../state/threads";
import { waitForThreadShell } from "../../state/entities";
import { openRevertConfirm } from "./ChatOverlayHosts";
import { assetEnvironment } from "../../state/assets";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { rewindToMessage } from "./chatViewSend";
import { makeThreadErrorSetter } from "../ChatView.logic";
import { toastManager } from "../ui/toast";
import { takeQueuedRuns, type FailedSendRestoreDecision } from "./failedSendRestore.logic";
interface TimelineRewindInput {
  readonly environmentId: EnvironmentId;
  readonly routeThreadRef: ScopedThreadRef;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly serverProjection: Pick<
    ThreadStructure,
    "checkpoints" | "checkpointScopes" | "messages"
  > | null;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly timelineMessages: ReadonlyArray<ChatMessage>;
  readonly phase: SessionPhase;
  readonly isSendBusy: boolean;
  readonly isRevertingCheckpoint: boolean;
  readonly supportsConversationRollback: boolean;
  readonly activeEnvironmentUnavailable: boolean;
  readonly activeEnvironmentUnavailableLabel: string | null;
  readonly promptRef: { current: string };
  readonly composerRef: ComposerHandleRef;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly setThreadError: ReturnType<typeof makeThreadErrorSetter>;
}

/**
 * Going back in a thread's timeline: reverting to an earlier turn (restoring that message into
 * the composer) and forking a new thread from a run.
 */
export function useTimelineRewind(input: TimelineRewindInput) {
  const m = useMessages();
  const {
    environmentId,
    routeThreadRef,
    routeThreadKey,
    currentRouteThreadKeyRef,
    serverProjection,
    activeThread,
    timelineMessages,
    phase,
    isSendBusy,
    isRevertingCheckpoint,
    supportsConversationRollback,
    activeEnvironmentUnavailable,
    activeEnvironmentUnavailableLabel,
    promptRef,
    composerRef,
    composerDraftTarget,
    setThreadError,
  } = input;
  const navigate = useNavigate();
  const router = useRouter();
  const createAttachmentAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });

  const revertThreadCheckpoint = useOrchestrationCommand(threadEnvironment.revertCheckpoint, {
    reportFailure: false,
  });
  const cancelQueuedRun = useAtomCommand(threadEnvironment.cancelQueuedRun, {
    reportFailure: false,
  });
  const forkThreadFromRun = useAtomCommand(threadEnvironment.forkFromRun, {
    reportFailure: false,
  });

  const onRevertToTurnCount = async (
    turnCount: number,
    messageId: MessageId,
    restoreFiles?: boolean,
  ) => {
    const localApi = readLocalApi();
    if (
      !localApi ||
      !activeThread ||
      isRevertingCheckpoint ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const message = timelineMessages.find((message) => message.id === messageId);
    if (!message || message.role !== "user") return;

    if (!supportsConversationRollback) {
      setThreadError(
        activeThread.id,
        m(
          msg(
            "This provider does not support reverting conversation history. Start a new thread instead.",
          ),
        ),
      );
      return;
    }
    if (activeEnvironmentUnavailable && activeEnvironmentUnavailableLabel) {
      setThreadError(
        activeThread.id,
        m(
          msg`Reconnect ${{ environment: activeEnvironmentUnavailableLabel }} before reverting checkpoints.`,
        ),
      );
      return;
    }
    if (phase === "running" || isSendBusy) {
      setThreadError(
        activeThread.id,
        m(msg("Interrupt the current turn before reverting checkpoints.")),
      );
      return;
    }
    if (restoreFiles === undefined) {
      openRevertConfirm(routeThreadKey, { turnCount, messageId });
      return;
    }

    useComposerDraftStore.setState((store) => ({
      rewindingThreadKeys: new Set(store.rewindingThreadKeys).add(routeThreadKey),
    }));
    setThreadError(activeThread.id, null);
    const rewind = await rewindToMessage({
      message,
      environmentId,
      routeThreadRef,
      threadId: activeThread.id,
      turnCount,
      restoreFiles,
      // Keep the live checkpoint identity when command context refetches a bounded window.
      checkpoint: findRevertCheckpoint(serverProjection, turnCount),
      draftTarget: composerDraftTarget,
      composerHasPendingAttachments: composerRef.current?.hasPendingAttachments() === true,
      createAssetUrl: createAttachmentAssetUrl,
      revertThreadCheckpoint,
    });
    useComposerDraftStore.setState((store) => {
      const remaining = new Set(store.rewindingThreadKeys);
      remaining.delete(routeThreadKey);
      return { rewindingThreadKeys: remaining };
    });
    if (rewind.error !== null) {
      setThreadError(activeThread.id, rewind.error);
      return;
    }
    if (currentRouteThreadKeyRef.current === routeThreadKey) {
      const nextPrompt = rewind.prompt;
      promptRef.current = nextPrompt;
      composerRef.current?.resetCursorState({ prompt: nextPrompt, cursor: nextPrompt.length });
      requestAnimationFrame(() => {
        if (currentRouteThreadKeyRef.current === routeThreadKey) composerRef.current?.focusAtEnd();
      });
    }
  };
  const onRevertToTurnCountStable = useStableCallback(onRevertToTurnCount);
  const onConfirmRevert = (turnCount: number, messageId: MessageId, restoreFiles: boolean) => {
    void onRevertToTurnCount(turnCount, messageId, restoreFiles);
  };
  const onConfirmRevertStable = useStableCallback(onConfirmRevert);

  const onForkFromRun = async (input: {
    readonly sourceThreadId: ThreadId;
    readonly runId: RunId;
  }) => {
    if (!activeThread || activeEnvironmentUnavailable) return;
    const sourcePathname = (router.state.resolvedLocation ?? router.state.location).pathname;
    const targetThreadId = newThreadId();
    const targetThreadRef = scopeThreadRef(environmentId, targetThreadId);
    const result = await forkThreadFromRun({
      environmentId,
      input: {
        sourceThreadId: input.sourceThreadId,
        targetThreadId,
        runId: input.runId,
        title: m(msg`${{ title: activeThread.title }} fork`),
      },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setThreadError(
          activeThread.id,
          thrownErrorMessage(error, m) ?? m(msg("Failed to fork this response.")),
        );
      }
      return;
    }
    const targetThreadReady = await waitForThreadShell(targetThreadRef);
    if (!targetThreadReady) {
      setThreadError(
        activeThread.id,
        m(
          msg(
            "The fork was created, but its thread data did not reach this client. Reconnect and try opening it from the sidebar.",
          ),
        ),
      );
      return;
    }
    // The source is the chat on screen; latestLocation also holds a pending navigation away from it.
    if (router.latestLocation.pathname !== sourcePathname) return;
    await navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(targetThreadRef),
    });
  };
  const onForkFromRunStable = useStableCallback(onForkFromRun);
  const onRevertTimelineTurn = (targetTurnCount: number, messageId: MessageId) => {
    void onRevertToTurnCountStable(targetTurnCount, messageId);
  };
  const onRevertTimelineTurnStable = useStableCallback(onRevertTimelineTurn);
  const showFailedSendSkipped = (decision: FailedSendRestoreDecision) =>
    toastManager.add({
      type: "error",
      title: m(msg("Message not sent")),
      description: m(
        msg`${{ error: decision.error ?? m(msg("The provider rejected the message.")) }} Use edit on your message to try it again.`,
      ),
    });
  /**
   * Puts a message the provider rejected back in the composer, ahead of the current draft, with
   * the held queue behind it. The rewind goes first: until it succeeds nothing else changes, so
   * a failed rewind leaves the draft and the queue as they were. Queued runs are cancelled only
   * after that, one at a time, and a message enters the draft only once its run left the queue.
   */
  const restoreFailedSend = async (decision: FailedSendRestoreDecision) => {
    const providerError = decision.error ?? m(msg("The provider rejected the message."));
    const showSkipped = () => showFailedSendSkipped(decision);
    if (decision.kind === "skip" || !activeThread) {
      showSkipped();
      return;
    }
    const projection = serverProjection;
    const findMessage = (messageId: MessageId): ChatMessage | undefined => {
      const shown = timelineMessages.find((message) => message.id === messageId);
      if (shown) return shown;
      const stored = projection?.messages.find((message) => message.id === messageId);
      if (!stored) return undefined;
      return {
        id: stored.id,
        role: "user",
        text: stored.text,
        attachments: stored.attachments,
        context: stored.context,
        runId: stored.runId,
        streaming: false,
        createdAt: DateTime.formatIso(stored.createdAt),
        updatedAt: DateTime.formatIso(stored.updatedAt),
      };
    };
    const message = findMessage(decision.messageId);
    const queued = decision.queuedRuns.flatMap(({ runId, messageId }) => {
      const queuedMessage = findMessage(messageId);
      return queuedMessage ? [{ runId, message: queuedMessage }] : [];
    });
    if (!message || queued.length !== decision.queuedRuns.length) {
      showSkipped();
      return;
    }
    const threadId = activeThread.id;
    let stillQueued = 0;
    const checkpoint = findRevertCheckpoint(serverProjection, decision.turnCount);
    useComposerDraftStore.setState((store) => ({
      rewindingThreadKeys: new Set(store.rewindingThreadKeys).add(routeThreadKey),
    }));
    const rewind = await rewindToMessage({
      message,
      environmentId,
      routeThreadRef,
      threadId,
      turnCount: decision.turnCount,
      restoreFiles: false,
      checkpoint,
      draftTarget: composerDraftTarget,
      composerHasPendingAttachments: composerRef.current?.hasPendingAttachments() === true,
      createAssetUrl: createAttachmentAssetUrl,
      revertThreadCheckpoint,
      placement: "prepend",
      followingMessages: queued.map(({ message }) => message),
      afterRevert: async () => {
        const result = await takeQueuedRuns(decision.queuedRuns, async (runId) => {
          const cancelled = await cancelQueuedRun({ environmentId, input: { threadId, runId } });
          return cancelled._tag === "Success";
        });
        stillQueued = result.stillQueued;
        return result.taken;
      },
    });
    useComposerDraftStore.setState((store) => {
      const remaining = new Set(store.rewindingThreadKeys);
      remaining.delete(routeThreadKey);
      return { rewindingThreadKeys: remaining };
    });
    if (rewind.error !== null) {
      toastManager.add({
        type: "error",
        title: m(msg("Message not sent")),
        description: m(
          msg`${{ error: providerError }} It could not go back to the composer: ${{ rewindError: rewind.error }}`,
        ),
      });
      return;
    }
    toastManager.add({
      type: stillQueued > 0 ? "warning" : "error",
      title: m(msg("Message not sent")),
      description: [
        providerError,
        rewind.restoredFollowing === 0
          ? m(msg("Your message went back to the composer."))
          : m(
              msg`${plural(
                { count: rewind.restoredFollowing },
                {
                  one: part`Your message and ${{ count: rewind.restoredFollowing }} queued message went back to the composer.`,
                  other: part`Your message and ${{ count: rewind.restoredFollowing }} queued messages went back to the composer.`,
                },
              )}`,
            ),
        ...(stillQueued > 0
          ? [
              m(
                msg`${plural(
                  { count: stillQueued },
                  {
                    one: part`${{ count: stillQueued }} queued message could not be removed and is still queued.`,
                    other: part`${{ count: stillQueued }} queued messages could not be removed and are still queued.`,
                  },
                )}`,
              ),
            ]
          : []),
      ].join(" "),
    });
    if (currentRouteThreadKeyRef.current === routeThreadKey) {
      const nextPrompt = rewind.prompt;
      promptRef.current = nextPrompt;
      composerRef.current?.resetCursorState({ prompt: nextPrompt, cursor: nextPrompt.length });
      requestAnimationFrame(() => {
        if (currentRouteThreadKeyRef.current === routeThreadKey) composerRef.current?.focusAtEnd();
      });
    }
  };
  const restoreFailedSendStable = useStableCallback(async (decision: FailedSendRestoreDecision) => {
    try {
      await restoreFailedSend(decision);
    } catch {
      showFailedSendSkipped(decision);
    }
  });
  return {
    restoreFailedSendStable,
    onConfirmRevertStable,
    onForkFromRunStable,
    onRevertTimelineTurnStable,
  };
}
