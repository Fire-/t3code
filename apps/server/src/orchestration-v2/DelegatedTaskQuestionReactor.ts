import {
  CommandId,
  MessageId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { isApprovalRequestKind } from "@t3tools/contracts/providerPolicy";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { reportLabel } from "@t3tools/provider-core/server/notification";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  delegatedTaskRuns,
  isQuietFollowup,
  parentJoinedFollowup,
} from "./RestartBackgroundNote.ts";
import * as ThreadAssociations from "./ThreadAssociations.ts";

const APPROVAL_ITEM_POLLS = 20;
const APPROVAL_ITEM_POLL_INTERVAL = "100 millis";

const wakesParent = (kind: OrchestrationV2RuntimeRequest["kind"]) =>
  kind === "user_input" || isApprovalRequestKind(kind);

type ApprovalItem = Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }>;

/** Who is woken about a thread's pending requests: the thread that delegated it, else its supervisor. */
type WakeRoute = { readonly to: "parent" | "supervisor"; readonly threadId: ThreadId };

const wakeKinds = {
  parent: "delegated-task-question",
  supervisor: "supervised-thread-request",
} as const;

/** One wake per request: the ids are derived from it, so a repeated event dispatches nothing new. */
const wakeIds = (route: WakeRoute, threadId: ThreadId, requestId: RuntimeRequestId) => {
  const kind = wakeKinds[route.to];
  const key =
    route.to === "parent"
      ? `${route.threadId}:${requestId}`
      : `${route.threadId}:${threadId}:${requestId}`;
  return {
    key,
    commandId: CommandId.make(`server:${kind}:${key}`),
    cancelCommandId: CommandId.make(`server:${kind}-cancel:${key}`),
    messageId: MessageId.make(`message:${kind}:${key}`),
  };
};

const approvalText = (input: {
  readonly subject: string;
  readonly reader: "child" | "thread";
  readonly worktreePath: string | null;
  readonly approval: ApprovalItem | undefined;
  readonly threadId: ThreadId;
  readonly request: OrchestrationV2RuntimeRequest;
}) => {
  const { approval, reader, request } = input;
  const detail = approval?.prompt?.trim() || approval?.title?.trim() || "(no details given)";
  const ids = `"threadId":"${input.threadId}","requestId":"${request.id}"`;
  return [
    `${input.subject} is blocked on a ${request.kind} approval and cannot continue until it is answered.`,
    "",
    `- requestId ${request.id}, kind ${request.kind}`,
    `- ${request.kind === "command" ? "Command" : request.kind.startsWith("file") ? "Files" : "Request"}: ${detail}`,
    `- Working directory: ${input.worktreePath ?? "the project root"}`,
    `- The ${reader}'s reason: ${approval?.reason?.trim() || "no reason given"}`,
    ...(request.responseCapability.type === "not_resumable"
      ? [`- The ${reader} can no longer receive an answer: ${request.responseCapability.reason}`]
      : []),
    "",
    `Only the user can approve it. You can deny it with a note the ${reader} reads as the reason, or escalate it to the user with your recommendation. The first answer wins.`,
    `Deny: t3_pending_request {"action":"deny",${ids},"note":"<what the ${reader} should do instead>"}`,
    `Escalate: t3_pending_request {"action":"escalate",${ids},"recommendation":"approve or deny","why":"<your reason>"}`,
  ].join("\n");
};

export class DelegatedTaskQuestionReactor extends Context.Service<
  DelegatedTaskQuestionReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/DelegatedTaskQuestionReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const routeOf = (
    thread: Pick<OrchestrationV2AppThread, "id" | "lineage" | "supervisorThreadId">,
  ): WakeRoute | null => {
    const parentThreadId = ThreadAssociations.delegatingParentOf(thread);
    if (parentThreadId !== null) return { to: "parent", threadId: parentThreadId };
    const { supervisorThreadId } = thread;
    return supervisorThreadId == null || supervisorThreadId === thread.id
      ? null
      : { to: "supervisor", threadId: supervisorThreadId };
  };

  // A cleared supervisor is null, so only a thread that never had one takes the file's.
  const importStoredSupervisors = ThreadAssociations.storedSupervisors(stateDir).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    Effect.flatMap(
      Effect.forEach(
        ({ threadId, supervisorThreadId }) =>
          Effect.gen(function* () {
            const thread = yield* projections.getThread(threadId);
            if (thread.deletedAt !== null || thread.supervisorThreadId !== undefined) return;
            yield* engine.dispatch({
              type: "thread.supervisor.set",
              commandId: CommandId.make(`server:import-supervisor:${threadId}`),
              threadId,
              supervisorThreadId,
            });
          }).pipe(
            Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.void }),
            Effect.catchCause((cause) =>
              Effect.logWarning("importing a thread's supervisor failed", { threadId, cause }),
            ),
          ),
        { discard: true },
      ),
    ),
  );

  const linkTo = Effect.fnUntraced(function* (threadId: ThreadId, title: string) {
    const environmentId = Option.isSome(environment)
      ? yield* environment.value.getEnvironmentId.pipe(Effect.option)
      : Option.none();
    return Option.isSome(environmentId)
      ? formatThreadLink({ environmentId: environmentId.value, threadId }, title)
      : `"${title}"`;
  });

  const readApproval = Effect.fnUntraced(function* (
    threadId: ThreadId,
    request: OrchestrationV2RuntimeRequest,
  ) {
    const read = projections
      .getThreadRecords(threadId, ["turnItems"], { turnItemTypes: ["approval_request"] })
      .pipe(
        Effect.map((records) => {
          const item = records.turnItems.find(
            (candidate) =>
              candidate.type === "approval_request" && candidate.requestId === request.id,
          );
          return {
            thread: records.thread,
            approval: item?.type === "approval_request" ? item : undefined,
          };
        }),
      );
    // Adapters can project the request before its approval item, and the wake needs the item's text.
    let { thread, approval } = yield* read;
    for (let attempt = 0; approval === undefined && attempt < APPROVAL_ITEM_POLLS; attempt++) {
      yield* Effect.sleep(APPROVAL_ITEM_POLL_INTERVAL);
      ({ thread, approval } = yield* read);
    }
    return { thread, approval };
  });

  const wakeParent = Effect.fnUntraced(function* (
    task: OrchestrationV2Subagent,
    request: OrchestrationV2RuntimeRequest,
  ) {
    const childThreadId = task.childThreadId;
    if (childThreadId === null) return;
    const ids = wakeIds({ to: "parent", threadId: task.threadId }, childThreadId, request.id);
    const label = reportLabel(task.title?.trim() || task.prompt);
    const isApproval = isApprovalRequestKind(request.kind);
    let text: string;
    if (isApproval) {
      const { thread, approval } = yield* readApproval(childThreadId, request);
      const title = thread.title?.trim() || task.title?.trim() || task.prompt;
      text = approvalText({
        subject: `Delegated task ${task.id} (${yield* linkTo(childThreadId, title)})`,
        reader: "child",
        worktreePath: thread.worktreePath,
        approval,
        threadId: childThreadId,
        request,
      });
    } else {
      const situation =
        request.responseCapability.type === "message"
          ? `Delegated task ${task.id} asked a question and is still working.`
          : `Delegated task ${task.id} is blocked on a question and cannot continue until it is answered.`;
      text = `${situation} Read it with t3_pending_request action read, threadId ${childThreadId}, and requestId ${request.id}. Answer it with action respond when the answer follows from the task or the user's instructions; otherwise ask the user, then answer it. If it is no longer pending, it was answered or dismissed.`;
    }
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: ids.commandId,
      threadId: task.threadId,
      messageId: ids.messageId,
      text,
      notification: {
        source: { kind: "delegated_task", taskIds: [task.id], childThreadId },
        outcome: "updated",
        summary: `Delegated task${label === undefined ? "" : ` "${label}"`} ${isApproval ? "needs approval" : "has a question"}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const wakeSupervisor = Effect.fnUntraced(function* (
    supervisorThreadId: ThreadId,
    threadId: ThreadId,
    request: OrchestrationV2RuntimeRequest,
  ) {
    const supervisor = yield* projections.getThread(supervisorThreadId);
    if (supervisor.archivedAt !== null || supervisor.deletedAt !== null) return;
    const ids = wakeIds({ to: "supervisor", threadId: supervisorThreadId }, threadId, request.id);
    const isApproval = isApprovalRequestKind(request.kind);
    const { thread, approval } = isApproval
      ? yield* readApproval(threadId, request)
      : { thread: yield* projections.getThread(threadId), approval: undefined };
    const title = thread.title?.trim() || "Untitled thread";
    const subject = `Thread ${yield* linkTo(threadId, title)}, which you supervise,`;
    const requestIds = `"threadId":"${threadId}","requestId":"${request.id}"`;
    const text = isApproval
      ? approvalText({
          subject,
          reader: "thread",
          worktreePath: thread.worktreePath,
          approval,
          threadId,
          request,
        })
      : [
          `${subject} ${request.responseCapability.type === "message" ? "asked a question and is still working." : "is blocked on a question and cannot continue until it is answered."}`,
          `Read it: t3_pending_request {"action":"read",${requestIds}}`,
          `Answer it when the answer follows from the thread's work or the user's instructions; otherwise ask the user, then answer it: t3_pending_request {"action":"respond",${requestIds},"answers":{"<question id>":"<answer>"}}`,
          "If it is no longer pending, it was answered or dismissed.",
        ].join("\n");
    const label = reportLabel(title);
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: ids.commandId,
      threadId: supervisorThreadId,
      messageId: ids.messageId,
      text,
      notification: {
        source: { kind: "system" },
        outcome: "updated",
        summary: `Supervised thread${label === undefined ? "" : ` "${label}"`} ${isApproval ? "needs approval" : "has a question"}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const cancelQueuedWakes = Effect.fnUntraced(function* (
    route: WakeRoute,
    threadId: ThreadId,
    requestIds: ReadonlyArray<RuntimeRequestId>,
  ) {
    const woken = yield* projections.getThreadRecords(route.threadId, ["runs"], {
      runStatuses: ["queued"],
    });
    for (const requestId of requestIds) {
      const ids = wakeIds(route, threadId, requestId);
      const queued = woken.runs.find(
        (run) => run.status === "queued" && run.userMessageId === ids.messageId,
      );
      if (queued === undefined) continue;
      yield* engine
        .dispatch({
          type: "queued-run.cancel",
          commandId: ids.cancelCommandId,
          threadId: route.threadId,
          runId: queued.id,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("cancelling a pending request wake failed", {
              threadId: route.threadId,
              requestId,
              cause,
            }),
          ),
        );
    }
  });
  // Runs for every domain event; most events return before any work is needed.
  const handle: DelegatedTaskQuestionReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "run.updated") {
        if (!["completed", "failed", "waiting"].includes(event.payload.status)) return;
        const parent = yield* projections.getThreadRecords(event.threadId, ["subagents"], {
          subagentRunIds: [event.payload.id],
          subagentStatuses: ["idle", "pending", "running", "waiting"],
        });
        if (parent.thread.archivedAt !== null || parent.thread.deletedAt !== null) return;
        for (const task of parent.subagents) {
          if (
            task.origin !== "app_owned" ||
            task.completionWake !== "settled_only" ||
            task.completionDelivery?.state === "disposed" ||
            task.childThreadId === null
          ) {
            continue;
          }
          // A question can arrive after the parent read, so check each child separately.
          const child = yield* projections.getThreadRecords(
            task.childThreadId,
            ["runtimeRequests"],
            {
              runtimeRequestStatuses: ["pending"],
            },
          );
          for (const request of child.runtimeRequests) {
            // Only live questions are held back during a blocking wait, so only they catch up.
            if (request.kind !== "user_input" || request.responseCapability.type !== "live") {
              continue;
            }
            yield* wakeParent(task, request).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("catching up a delegated task question failed", {
                  taskId: task.id,
                  requestId: request.id,
                  cause,
                }),
              ),
            );
          }
        }
        return;
      }
      if (event.type === "subagent.updated") {
        const task = event.payload;
        if (
          task.origin !== "app_owned" ||
          task.childThreadId === null ||
          !["completed", "failed", "cancelled", "interrupted"].includes(task.status)
        ) {
          return;
        }
        // A settled task can no longer use an answer to its still-pending questions.
        const { runtimeRequests } = yield* projections.getThreadRecords(task.childThreadId, [
          "runtimeRequests",
        ]);
        const questions = runtimeRequests.filter((request) => wakesParent(request.kind));
        if (questions.length === 0) return;
        const { nodes } = yield* projections.getThreadRecords(task.childThreadId, ["nodes"], {
          nodeIds: questions.map((request) => request.nodeId),
        });
        const child = yield* projections.getThreadRecords(task.childThreadId, ["runs"], {
          runIds: nodes.flatMap((node) => node.runId ?? []),
        });
        const taskRunIds = new Set(
          child.runs
            .filter(
              (run) =>
                run.delegatedTaskId === task.id ||
                (run.delegatedTaskId === undefined &&
                  child.thread.forkedFrom?.type === "node" &&
                  child.thread.forkedFrom.nodeId === task.id),
            )
            .map((run) => run.id),
        );
        const taskNodeIds = new Set(
          nodes
            .filter((node) => node.runId !== null && taskRunIds.has(node.runId))
            .map((node) => node.id),
        );
        yield* cancelQueuedWakes(
          { to: "parent", threadId: task.threadId },
          task.childThreadId,
          questions
            .filter((request) => taskNodeIds.has(request.nodeId))
            .map((request) => request.id),
        );
        return;
      }
      if (event.type !== "runtime-request.updated" || !wakesParent(event.payload.kind)) {
        return;
      }
      const child = yield* projections.getThread(event.threadId);
      const route = routeOf(child);
      if (route === null) return;
      const request = yield* projections.getRuntimeRequest(event.threadId, event.payload.id);
      if (event.payload.status !== "pending" || request?.status !== "pending") {
        yield* cancelQueuedWakes(route, child.id, [event.payload.id]);
        return;
      }
      if (route.to === "supervisor") {
        yield* wakeSupervisor(route.threadId, child.id, request);
        return;
      }
      const parentThreadId = route.threadId;
      const {
        runs: [askingRun],
      } = yield* projections.getThreadRecords(child.id, ["runs"], {
        runIds: event.runId === undefined ? [] : [event.runId],
      });
      const run =
        askingRun ??
        (yield* projections.getThreadRecords(child.id, ["runs"], { latestRunLimit: 1 })).runs[0];
      const taskId =
        run?.delegatedTaskId ??
        (child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined);
      if (taskId === undefined) return;
      const parent = yield* projections.getThreadRecords(parentThreadId, ["subagents", "runs"], {
        subagentIds: [taskId],
        runStatuses: ["preparing", "starting", "running"],
      });
      const task = parent.subagents.find((candidate) => candidate.origin === "app_owned");
      if (
        task === undefined ||
        parent.thread.archivedAt !== null ||
        parent.thread.deletedAt !== null
      ) {
        return;
      }
      if (isQuietFollowup(task, child)) {
        const controls = yield* projections.getDelegatedChildControls(child.id, {
          taskIds: [task.id],
          windowSize: Orchestrator.DELEGATED_CHILD_RUN_WINDOW,
        });
        const { messages } = yield* projections.getThreadRecords(child.id, ["messages"], {
          messageRoles: ["user"],
          messageRunIds: delegatedTaskRuns(controls, task.id).map(({ id }) => id),
        });
        if (!parentJoinedFollowup(messages, parentThreadId)) return;
      }
      // A blocking delegate_task wait delivers the question itself.
      if (
        event.payload.kind === "user_input" &&
        task.completionWake === "settled_only" &&
        event.payload.responseCapability.type === "live" &&
        parent.runs.some((run) => run.id === task.runId)
      ) {
        return;
      }
      yield* wakeParent(task, request);
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("waking a thread about a pending request failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  // Every wake and cancel goes to the parent or supervisor, so keying by it keeps a request's
  // wake ahead of its cancel while a busy thread's lock delays only that thread's reactions.
  const wokenThreadOf = (event: OrchestrationV2DomainEvent) => {
    switch (event.type) {
      case "run.updated":
        return Effect.succeed(event.threadId);
      case "subagent.updated":
        return Effect.succeed(event.payload.threadId);
      case "runtime-request.updated":
        return wakesParent(event.payload.kind)
          ? projections
              .getThread(event.threadId)
              .pipe(Effect.map((thread) => routeOf(thread)?.threadId ?? null))
          : Effect.succeed(null);
      default:
        return Effect.succeed(null);
    }
  };

  const start: DelegatedTaskQuestionReactor["Service"]["start"] = Effect.fn(
    "DelegatedTaskQuestionReactor.start",
  )(function* () {
    yield* forkParked(importStoredSupervisors);
    const reactions = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("lifecycle"), (event) =>
        wokenThreadOf(event).pipe(
          Effect.flatMap((wokenThreadId) =>
            wokenThreadId === null ? Effect.void : reactions.run(wokenThreadId, handle(event)),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("finding the thread to wake about a pending request failed", {
              threadId: event.threadId,
              cause,
            }),
          ),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("delegated task question event stream failed", { cause }),
        ),
      ),
    );
  });

  return { start, handle } satisfies DelegatedTaskQuestionReactor["Service"];
});

export const layer = Layer.effect(DelegatedTaskQuestionReactor, make);
