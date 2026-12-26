import type { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";

/**
 * Turn items that do not show the agent did anything: the user's own message, the failure, and
 * bookkeeping. Every other item type, including ones added later, counts as agent output.
 */
const NON_OUTPUT_ITEM_TYPES: ReadonlySet<string> = new Set([
  "user_message",
  "error",
  "checkpoint",
  "system_notice",
  "compaction",
  "handoff",
]);

export type FailedSendSkipReason =
  | "later-run-started"
  | "too-many-attachments"
  | "attachments-preparing"
  | "cannot-rewind";

export type FailedSendRestoreDecision =
  | {
      readonly kind: "restore";
      readonly runId: RunId;
      readonly messageId: MessageId;
      readonly turnCount: number;
      /** Held queued runs behind the failed one, in the order they would have run. */
      readonly queuedRuns: ReadonlyArray<{ readonly runId: RunId; readonly messageId: MessageId }>;
      readonly error: string | null;
    }
  | {
      readonly kind: "skip";
      readonly runId: RunId;
      readonly messageId: MessageId;
      readonly reason: FailedSendSkipReason;
      readonly error: string | null;
    };

type DecisionProjection = Pick<ThreadStructure, "runs" | "turnItems" | "messages">;

const runHasStarted = (run: OrchestrationV2Run) =>
  run.startedAt !== null || (run.status !== "queued" && run.status !== "cancelled");

/**
 * Whether a run this tab started failed before the agent produced anything, and if so whether
 * its message (and the held queue behind it) can go back to the composer. `null` means leave the
 * thread as it is with no special handling.
 */
export function decideFailedSendRestore(input: {
  readonly projection: DecisionProjection;
  readonly sentMessageIds: ReadonlySet<MessageId>;
  readonly handledRunIds: ReadonlySet<RunId>;
  readonly revertTurnCount: (messageId: MessageId) => number | undefined;
  readonly draftAttachmentCount: number;
  readonly composerHasPendingAttachments: boolean;
}): FailedSendRestoreDecision | null {
  const { projection } = input;
  const failed = projection.runs
    .filter(
      (run) =>
        run.status === "failed" &&
        input.sentMessageIds.has(run.userMessageId) &&
        !input.handledRunIds.has(run.id),
    )
    .reduce<OrchestrationV2Run | undefined>(
      (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
      undefined,
    );
  if (failed === undefined) return null;
  const items = projection.turnItems.filter((item) => item.runId === failed.id);
  // A stop request means the user ended the run; leave that to the existing flow.
  if (items.some((item) => item.type === "run_interrupt_request")) return null;
  if (items.some((item) => !NON_OUTPUT_ITEM_TYPES.has(item.type))) return null;
  const errorItem = items.findLast((item) => item.type === "error");
  const failure = errorItem?.type === "error" ? errorItem.failure : undefined;
  // A usage limit has its own wait-and-resume flow; the message is not the problem.
  if (failure?.class === "usage_limit") return null;
  const error = failure?.message ?? null;
  const base = { runId: failed.id, messageId: failed.userMessageId, error } as const;

  const later = projection.runs.filter((run) => run.ordinal > failed.ordinal);
  const queued = later
    .filter((run) => run.status === "queued" && !runHasStarted(run))
    .toSorted(
      (a, b) =>
        (a.queuePosition ?? Number.MAX_SAFE_INTEGER) -
          (b.queuePosition ?? Number.MAX_SAFE_INTEGER) || a.ordinal - b.ordinal,
    );
  const messageById = new Map(projection.messages.map((message) => [message.id, message]));
  // The server releases held agent and scheduled-task messages itself; only the user's wait.
  const typedByUser = (run: OrchestrationV2Run) => {
    const message = messageById.get(run.userMessageId);
    return message?.createdBy === "user" && message.scheduledTaskId === undefined;
  };
  // A run that is not held starts on its own; rewinding would race it.
  if (
    later.some(runHasStarted) ||
    queued.some((run) => run.queueHeld !== true && typedByUser(run))
  ) {
    return { kind: "skip", reason: "later-run-started", ...base };
  }
  const userQueued = queued.filter((run) => run.queueHeld === true && typedByUser(run));
  const failedMessage = messageById.get(failed.userMessageId);
  const turnCount = input.revertTurnCount(failed.userMessageId);
  if (failedMessage === undefined || turnCount === undefined) {
    return { kind: "skip", reason: "cannot-rewind", ...base };
  }
  if (input.composerHasPendingAttachments) {
    return { kind: "skip", reason: "attachments-preparing", ...base };
  }
  const attachmentCount =
    input.draftAttachmentCount +
    failedMessage.attachments.length +
    userQueued.reduce(
      (count, run) => count + (messageById.get(run.userMessageId)?.attachments.length ?? 0),
      0,
    );
  if (attachmentCount > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
    return { kind: "skip", reason: "too-many-attachments", ...base };
  }
  return {
    kind: "restore",
    ...base,
    turnCount,
    queuedRuns: userQueued.map((run) => ({ runId: run.id, messageId: run.userMessageId })),
  };
}

/**
 * The composer text after restoring messages: each restored prompt in order, then the draft the
 * user already had ("prepend"), or the draft first ("append"), separated by blank lines.
 */
export function composeRestoredPrompt(
  restored: ReadonlyArray<string>,
  existing: string,
  placement: "append" | "prepend",
): string {
  const parts = placement === "prepend" ? [...restored, existing] : [existing, ...restored];
  return parts.filter((part) => part.length > 0).join("\n\n");
}

/**
 * Cancels the queued runs in order and returns the messages whose runs left the queue. Stops at
 * the first failure so the runs left behind keep their order; `stillQueued` counts them.
 */
export async function takeQueuedRuns(
  queued: ReadonlyArray<{ readonly runId: RunId; readonly messageId: MessageId }>,
  cancel: (runId: RunId) => Promise<boolean>,
): Promise<{ readonly taken: ReadonlySet<MessageId>; readonly stillQueued: number }> {
  const taken = new Set<MessageId>();
  for (const [index, entry] of queued.entries()) {
    const cancelled = await cancel(entry.runId).catch(() => false);
    if (!cancelled) return { taken, stillQueued: queued.length - index };
    taken.add(entry.messageId);
  }
  return { taken, stillQueued: 0 };
}
// Per tab, in memory: a reload starts empty, so nothing restores twice and other tabs never do.
const sentMessageIds = new Set<MessageId>();
const handledRunIds = new Set<RunId>();

export function rememberSentMessage(messageId: MessageId): void {
  sentMessageIds.add(messageId);
}

export function readFailedSendTracking(): {
  readonly sentMessageIds: ReadonlySet<MessageId>;
  readonly handledRunIds: ReadonlySet<RunId>;
} {
  return { sentMessageIds, handledRunIds };
}

export function markFailedRunHandled(runId: RunId): void {
  handledRunIds.add(runId);
}
