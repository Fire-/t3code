import {
  type CommandId,
  isApprovalRequestKind,
  MessageId,
  type OrchestrationV2Command,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type * as Orchestrator from "./Orchestrator.ts";

/** What a delegating thread may do with its child's approval. Approving is the user's alone. */
export type ChildApprovalAction =
  | { readonly type: "deny"; readonly note: string }
  | {
      readonly type: "escalate";
      readonly recommendation: "approve" | "deny";
      readonly why: string;
    };

export class ChildApprovalRefused extends Schema.TaggedError<ChildApprovalRefused>()(
  "ChildApprovalRefused",
  { message: Schema.String },
) {}

export interface ChildApprovalThreads<E> {
  readonly dispatch: (command: OrchestrationV2Command) => Effect.Effect<unknown, E>;
  readonly getThreadRecords: Orchestrator.OrchestratorV2["Service"]["getThreadRecords"];
}

const NOT_PARENT =
  "Only the thread that delegated this task can answer its approvals. Ask the user instead.";
const APPROVE_REFUSED =
  "Only the user can approve a delegated task's request. Deny it with a note, or escalate it to the user with your recommendation.";
const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);

const refuse = (message: string) => new ChildApprovalRefused({ message });

const causeText = (error: unknown): string => {
  if (typeof error === "object" && error !== null) {
    if ("cause" in error && typeof error.cause === "string") return error.cause;
    if ("message" in error && typeof error.message === "string") return error.message;
  }
  return String(error);
};

export const answerChildApproval = Effect.fn("ChildApprovals.answerChildApproval")(function* <E>(
  threads: ChildApprovalThreads<E>,
  input: {
    readonly commandId: CommandId;
    /** The thread whose agent asks; it comes from the MCP session, never from tool input. */
    readonly callerThreadId: ThreadId | undefined;
    readonly childThreadId: ThreadId;
    readonly requestId: RuntimeRequestId;
    readonly action: ChildApprovalAction;
  },
) {
  const readChild = threads
    .getThreadRecords(input.childThreadId, ["runtimeRequests", "runs"])
    .pipe(Effect.mapError(() => refuse("The child thread was not found.")));
  const child = yield* readChild;
  if (
    input.callerThreadId === undefined ||
    child.thread.lineage.parentThreadId !== input.callerThreadId
  ) {
    return yield* refuse(NOT_PARENT);
  }
  const action = input.action as { readonly type: string };
  if (action.type !== "deny" && action.type !== "escalate") {
    return yield* refuse(APPROVE_REFUSED);
  }
  const request = child.runtimeRequests.find((candidate) => candidate.id === input.requestId);
  if (request === undefined || !isApprovalRequestKind(request.kind)) {
    return yield* refuse("No approval request has that requestId in the child thread.");
  }
  const alreadyAnswered = (status: string) =>
    refuse(
      `This approval was already answered (${status}), by the user or another reply. Nothing changed.`,
    );
  if (request.status !== "pending") return yield* alreadyAnswered(request.status);

  // A reply that loses a race with the user's answer reports the answer that won.
  const dispatchOrExplain = (command: OrchestrationV2Command) =>
    threads.dispatch(command).pipe(
      Effect.catch((error) =>
        readChild.pipe(
          Effect.flatMap((latest) => {
            const now = latest.runtimeRequests.find((candidate) => candidate.id === request.id);
            return Effect.fail(
              now !== undefined && now.status !== "pending"
                ? alreadyAnswered(now.status)
                : refuse(causeText(error)),
            );
          }),
        ),
      ),
    );

  if (input.action.type === "escalate") {
    const why = input.action.why.trim();
    if (!why) return yield* refuse("Escalate needs a `why` the user can read.");
    yield* dispatchOrExplain({
      type: "runtime-request.escalate",
      commandId: input.commandId,
      threadId: input.childThreadId,
      requestId: request.id,
      escalation: {
        byThreadId: input.callerThreadId,
        recommendation: input.action.recommendation,
        why,
      },
    });
    return { status: "escalated" as const };
  }

  const note = input.action.note.trim();
  if (!note) return yield* refuse("Deny needs a `note` telling the child what to do instead.");
  const reason = `Denied by the thread that delegated this task: ${note}`;
  const nativeFeedback =
    request.responseCapability.type === "live" &&
    request.responseCapability.supportsFeedback === true;
  yield* dispatchOrExplain({
    type: "runtime-request.respond",
    commandId: input.commandId,
    threadId: input.childThreadId,
    requestId: request.id,
    decision: "decline",
    ...(nativeFeedback ? { feedback: reason } : {}),
  });
  if (nativeFeedback) return { status: "denied" as const, noteDelivery: "feedback" as const };

  // Without native feedback the note follows the decline; a queued note can arrive too late.
  const { runs } = yield* threads
    .getThreadRecords(input.childThreadId, ["runs"])
    .pipe(Effect.orElseSucceed(() => ({ runs: [] as typeof child.runs })));
  const active = runs.find((run) => ACTIVE_RUN_STATUSES.has(run.status));
  const message = (
    dispatchMode: Extract<
      OrchestrationV2Command,
      { readonly type: "message.dispatch" }
    >["dispatchMode"],
  ) =>
    threads.dispatch({
      type: "message.dispatch",
      commandId: input.commandId.concat(":note") as CommandId,
      threadId: input.childThreadId,
      messageId: MessageId.make(`message:child-approval-note:${request.id}`),
      text: reason,
      attachments: [],
      dispatchMode,
      createdBy: "agent",
      creationSource: "server",
    });
  const noteDelivery = yield* (
    active === undefined
      ? message({ type: "queue_after_active" }).pipe(Effect.as("queued" as const))
      : message({ type: "steer_active", targetRunId: active.id }).pipe(
          Effect.as("steered" as const),
          Effect.catch(() =>
            message({ type: "queue_after_active" }).pipe(Effect.as("queued" as const)),
          ),
        )
  ).pipe(
    Effect.catch((error) =>
      Effect.logWarning("delivering a child approval denial note failed", { error }).pipe(
        Effect.as("failed" as const),
      ),
    ),
  );
  return { status: "denied" as const, noteDelivery };
});
