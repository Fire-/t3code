import type { RuntimeRequestId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderApprovalOption } from "@t3tools/contracts/providerPolicy";
import type { WebPushAction, WebPushLabels } from "@t3tools/contracts/webPush";
import * as Effect from "effect/Effect";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";

export type AlertKind = keyof WebPushLabels;
export type NotificationButton = WebPushAction["action"];

/** The buttons each kind of notification offers. Android shows at most two. */
const NOTIFICATION_BUTTONS = {
  approval: ["approve", "deny"],
  input: ["reply"],
  completed: ["reply"],
  failed: ["reply"],
} as const satisfies Record<AlertKind, ReadonlyArray<NotificationButton>>;

export const APPROVAL_DECISIONS = { approve: "accept", deny: "decline" } as const;

export interface AlertContent {
  /** The thread's own words for this alert: its last message, error, question or request. */
  readonly text: string | null;
  /** The buttons that would work right now. */
  readonly buttons: ReadonlyArray<NotificationButton>;
}

export type AlertContentSource = Pick<
  ThreadManagement.ThreadManagementService["Service"],
  "getThreadRecords" | "getThreadShell"
>;

/** A notification reply is one line of text, so it can only answer one question that takes it. */
export const takesTypedAnswer = (
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
): boolean => {
  const [question, ...others] = questions;
  return (
    question !== undefined &&
    others.length === 0 &&
    question.allowCustomAnswer !== false &&
    // Typed text cannot stand in for a required number of checked options.
    !(
      question.multiSelect === true &&
      question.required === true &&
      question.minSelections !== undefined
    )
  );
};

/** Whether the approval card offers this answer. Without its own options it offers both. */
export const offersApproval = (
  request: OrchestrationV2RuntimeRequest,
  options: ReadonlyArray<ProviderApprovalOption> | undefined,
  button: "approve" | "deny",
): boolean =>
  request.kind !== "user_input" &&
  request.kind !== "auth_refresh" &&
  request.kind !== "dynamic_tool_call" &&
  request.responseCapability.type === "live" &&
  (options === undefined ||
    options.some((option) => option.decision === APPROVAL_DECISIONS[button]));

/** One pending request with the card the thread shows for it, or null once it is answered. */
export const readPendingRequest = Effect.fn("WebPush.readPendingRequest")(function* (
  threads: Pick<AlertContentSource, "getThreadRecords">,
  threadId: ThreadId,
  requestId: RuntimeRequestId,
) {
  const records = yield* threads.getThreadRecords(threadId, ["runtimeRequests", "turnItems"], {
    runtimeRequestStatuses: ["pending"],
    turnItemRequestIds: [requestId],
  });
  const request = records.runtimeRequests.find(
    (candidate) => candidate.id === requestId && candidate.status === "pending",
  );
  if (request === undefined) return null;
  const item = records.turnItems.findLast(
    (candidate) =>
      (candidate.type === "approval_request" || candidate.type === "user_input_request") &&
      candidate.requestId === requestId,
  );
  return { request, item };
});

export const readAlertContent = Effect.fn("WebPush.readAlertContent")(function* (
  threads: AlertContentSource,
  alert: {
    readonly kind: AlertKind;
    readonly ownerThreadId: ThreadId;
    readonly requestId: RuntimeRequestId | null;
  },
): Effect.fn.Return<AlertContent, Effect.Error<ReturnType<AlertContentSource["getThreadShell"]>>> {
  const nothing: AlertContent = { text: null, buttons: [] };
  const offered = NOTIFICATION_BUTTONS[alert.kind];
  switch (alert.kind) {
    case "completed": {
      const shell = yield* threads.getThreadShell(alert.ownerThreadId);
      if (shell === null || shell.latestRunId === null) return { text: null, buttons: offered };
      const { messages } = yield* threads.getThreadRecords(alert.ownerThreadId, ["messages"], {
        messageRunIds: [shell.latestRunId],
        messageRoles: ["assistant"],
      });
      const last = messages.findLast((message) => message.text.trim() !== "");
      return { text: last?.text ?? null, buttons: offered };
    }
    case "failed": {
      const shell = yield* threads.getThreadShell(alert.ownerThreadId);
      return { text: shell?.lastError ?? null, buttons: offered };
    }
    case "approval":
    case "input": {
      if (alert.requestId === null) return nothing;
      const pending = yield* readPendingRequest(threads, alert.ownerThreadId, alert.requestId);
      if (pending === null) {
        // A secret or link card waits on the user without a runtime request behind it.
        const { turnItems } = yield* threads.getThreadRecords(alert.ownerThreadId, ["turnItems"], {
          turnItemId: alert.requestId as string as TurnItemId,
        });
        const card = turnItems.find(
          (item) => item.type === "secret_request" || item.type === "link_request",
        );
        return card === undefined ? nothing : { text: card.reason, buttons: [] };
      }
      const { request, item } = pending;
      if (item?.type === "user_input_request") {
        return {
          text: item.questions.map((question) => question.question).join("\n"),
          buttons:
            request.responseCapability.type !== "not_resumable" && takesTypedAnswer(item.questions)
              ? offered.filter((button) => button === "reply")
              : [],
        };
      }
      const options = item?.type === "approval_request" ? item.options : undefined;
      return {
        text: item?.type === "approval_request" ? (item.prompt ?? null) : null,
        buttons: offered.filter(
          (button) => button !== "reply" && offersApproval(request, options, button),
        ),
      };
    }
  }
});
