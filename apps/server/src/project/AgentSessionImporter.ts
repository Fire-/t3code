import {
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  isRuntimeModeAbove,
  AgentSessionImportProjectChangedError,
  AgentSessionImportProjectNotFoundError,
  AgentSessionScanError,
  AgentSessionSource,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ThreadId,
  TurnItemId,
  type AgentSessionImportInput,
  type AgentSessionImportResult,
  type AgentSessionImportSkipReason,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import * as ProjectService from "./ProjectService.ts";

const isProjectionStoreThreadNotFoundError = Schema.is(
  ProjectionStore.ProjectionStoreThreadNotFoundError,
);

const IMPORT_EVENT_PREFIX = "agent-session-import:v2";
const CLAUDE_SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class AgentSessionUnresumableSessionError extends Schema.TaggedError<AgentSessionUnresumableSessionError>()(
  "AgentSessionUnresumableSessionError",
  {
    source: AgentSessionSource,
    providerSessionId: Schema.String,
  },
) {
  override get message(): string {
    return `Session '${this.providerSessionId}' from '${this.source}' cannot be resumed.`;
  }
}

class AgentSessionThreadProjectConflictError extends Schema.TaggedError<AgentSessionThreadProjectConflictError>()(
  "AgentSessionThreadProjectConflictError",
  {
    threadId: ThreadId,
    expectedProjectId: ProjectId,
    actualProjectId: ProjectId,
  },
) {
  override get message(): string {
    return `Imported thread '${this.threadId}' belongs to project '${this.actualProjectId}', not '${this.expectedProjectId}'.`;
  }
}

class AgentSessionThreadModifiedError extends Schema.TaggedError<AgentSessionThreadModifiedError>()(
  "AgentSessionThreadModifiedError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return `Imported thread '${this.threadId}' already contains non-imported activity.`;
  }
}

// ACP imports read the history while holding the session-mutation lock, and an agent can
// leave session/resume or initialize unanswered. Longer than session/load's own deadline.
const NATIVE_HISTORY_READ_TIMEOUT = "2 minutes";

/**
 * Whether a thread bound to a native session still lacks its native history.
 * Once a turn has run, the native session also holds that turn's messages, so
 * its history can no longer be imported as run-less items.
 */
export function isNativeHistoryPending(input: {
  readonly historyOrigin: OrchestrationV2AppThread["historyOrigin"];
  readonly hasRun: boolean;
}): boolean {
  return input.historyOrigin !== "v1_import" && !input.hasRun;
}

function dateTime(value: string): DateTime.Utc {
  return DateTime.makeUnsafe(value);
}

type HistoryMessage = Omit<AgentSessionScanner.AgentSessionThreadMessage, "role"> & {
  readonly role: AgentSessionScanner.AgentSessionThreadMessage["role"] | "reasoning";
};

const importThreadId = (providerInstanceId: string, providerSessionId: string) =>
  ThreadId.make(`import:${providerInstanceId}:${providerSessionId}`);

function messageEvents(input: {
  readonly threadId: ThreadId;
  readonly index: number;
  readonly ordinal: number;
  readonly message: HistoryMessage;
}): ReadonlyArray<OrchestrationV2DomainEvent> {
  const ordinal = input.ordinal;
  const suffix = String(input.index).padStart(6, "0");
  const messageId = MessageId.make(`${input.threadId}:${suffix}`);
  const turnItemId = TurnItemId.make(
    `${IMPORT_EVENT_PREFIX}:turn-item:${input.threadId}:${suffix}`,
  );
  const at = dateTime(input.message.createdAt);
  const common = {
    id: turnItemId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  };
  const turnItemEvent = (payload: OrchestrationV2TurnItem): OrchestrationV2DomainEvent => ({
    id: EventId.make(turnItemId),
    type: "turn-item.updated",
    threadId: input.threadId,
    occurredAt: at,
    payload,
  });
  if (input.message.role === "reasoning") {
    return [
      turnItemEvent({ ...common, type: "reasoning", text: input.message.text, streaming: false }),
    ];
  }
  const message: OrchestrationV2ConversationMessage = {
    createdBy: input.message.role === "user" ? "user" : "agent",
    creationSource: "server",
    id: messageId,
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    role: input.message.role,
    text: input.message.text,
    attachments: [],
    streaming: false,
    createdAt: at,
    updatedAt: at,
  };
  const turnItem: OrchestrationV2TurnItem =
    input.message.role === "user"
      ? {
          ...common,
          createdBy: "user",
          creationSource: "server",
          type: "user_message",
          messageId,
          inputIntent: "turn_start",
          text: input.message.text,
          attachments: [],
        }
      : {
          ...common,
          type: "assistant_message",
          messageId,
          text: input.message.text,
          streaming: false,
        };
  return [
    {
      id: EventId.make(`${IMPORT_EVENT_PREFIX}:message:${input.threadId}:${suffix}`),
      type: "message.updated",
      threadId: input.threadId,
      occurredAt: at,
      payload: message,
    },
    turnItemEvent(turnItem),
  ];
}

function historyTruncatedEvent(input: {
  readonly threadId: ThreadId;
  readonly at: DateTime.Utc;
  readonly omittedMessageCount: number;
}): OrchestrationV2DomainEvent {
  const { threadId, at, omittedMessageCount } = input;
  return {
    id: EventId.make(`${IMPORT_EVENT_PREFIX}:history-truncated:${threadId}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: at,
    payload: {
      id: TurnItemId.make(`${IMPORT_EVENT_PREFIX}:history-truncated:${threadId}`),
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      type: "system_notice",
      message: `${omittedMessageCount} earlier ${omittedMessageCount === 1 ? "message was" : "messages were"} not imported. This thread keeps the first user message and the most recent history. The original session transcript is unchanged.`,
    },
  };
}

function activityEvent(input: {
  readonly threadId: ThreadId;
  readonly thread: AgentSessionScanner.AgentSessionThread;
  /** Thinking is numbered apart from other activity, so the ids of threads imported before it stay put. */
  readonly kindIndex: number;
  readonly ordinal: number;
  readonly entry: AgentSessionScanner.AgentSessionThreadActivity;
}): OrchestrationV2DomainEvent {
  const { activity } = input.entry;
  const key = `${input.threadId}:${activity.kind === "reasoning" ? "reasoning" : "activity"}:${String(input.kindIndex).padStart(6, "0")}`;
  const startedAt = dateTime(input.entry.startedAt);
  const completedAt = dateTime(input.entry.completedAt);
  const common = {
    id: TurnItemId.make(`${IMPORT_EVENT_PREFIX}:turn-item:${key}`),
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    startedAt,
    completedAt,
    updatedAt: completedAt,
  };
  const turnItem: OrchestrationV2TurnItem =
    activity.kind === "tool"
      ? { ...common, ...activity.item }
      : activity.kind === "subagent"
        ? {
            ...common,
            type: "subagent",
            status: activity.status,
            title: activity.title,
            // Clients fall back to the item's own fields when no subagent record exists.
            subagentId: NodeId.make(`${IMPORT_EVENT_PREFIX}:subagent:${key}`),
            origin: "provider_native",
            driver: ProviderDriverKind.make(input.thread.source),
            providerInstanceId: input.thread.providerInstanceId,
            childThreadId: null,
            prompt: activity.prompt,
            result: activity.result,
          }
        : activity.kind === "reasoning"
          ? {
              ...common,
              type: "reasoning",
              status: "completed",
              title: null,
              text: activity.text,
              streaming: false,
            }
          : {
              ...common,
              type: "system_notice",
              status: "completed",
              title: activity.message,
              message: activity.message,
            };
  return {
    id: EventId.make(`${IMPORT_EVENT_PREFIX}:turn-item:${key}`),
    type: "turn-item.updated",
    threadId: input.threadId,
    occurredAt: completedAt,
    payload: turnItem,
  };
}

/** The todo list a TodoWrite call wrote, as live turns show it. History has no runs, so no plan. */
function todoListEvent(input: {
  readonly threadId: ThreadId;
  readonly index: number;
  readonly ordinal: number;
  readonly entry: AgentSessionScanner.AgentSessionThreadActivity;
  readonly steps: Extract<OrchestrationV2TurnItem, { readonly type: "todo_list" }>["steps"];
}): OrchestrationV2DomainEvent {
  const key = `${input.threadId}:todos:${String(input.index).padStart(6, "0")}`;
  const completedAt = dateTime(input.entry.completedAt);
  return {
    id: EventId.make(`${IMPORT_EVENT_PREFIX}:turn-item:${key}`),
    type: "turn-item.updated",
    threadId: input.threadId,
    occurredAt: completedAt,
    payload: {
      id: TurnItemId.make(`${IMPORT_EVENT_PREFIX}:turn-item:${key}`),
      threadId: input.threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.ordinal,
      startedAt: dateTime(input.entry.startedAt),
      completedAt,
      updatedAt: completedAt,
      type: "todo_list",
      status: "completed",
      title: null,
      planId: PlanId.make(`${IMPORT_EVENT_PREFIX}:plan:${key}`),
      steps: input.steps,
    },
  };
}

/** Messages and the activity between them, in transcript order. */
function historyEvents(
  threadId: ThreadId,
  thread: AgentSessionScanner.AgentSessionThread,
): ReadonlyArray<OrchestrationV2DomainEvent> {
  const events: Array<OrchestrationV2DomainEvent> = [];
  let ordinal = 0;
  let activityIndex = 0;
  let reasoningCount = 0;
  let otherActivityCount = 0;
  let todoListCount = 0;
  const emitActivitiesBefore = (position: number) => {
    for (
      let entry = thread.activities[activityIndex];
      entry !== undefined && entry.position <= position;
      entry = thread.activities[++activityIndex]
    ) {
      const kindIndex =
        entry.activity.kind === "reasoning" ? reasoningCount++ : otherActivityCount++;
      events.push(activityEvent({ threadId, thread, kindIndex, ordinal: ++ordinal, entry }));
      if (entry.activity.kind === "tool" && entry.activity.todoSteps !== undefined) {
        events.push(
          todoListEvent({
            threadId,
            index: todoListCount++,
            ordinal: ++ordinal,
            entry,
            steps: entry.activity.todoSteps,
          }),
        );
      }
    }
  };
  thread.messages.forEach((message, index) => {
    emitActivitiesBefore(index);
    events.push(...messageEvents({ threadId, index, ordinal: ++ordinal, message }));
  });
  emitActivitiesBefore(Number.POSITIVE_INFINITY);
  return events;
}

/** The session's history before T3 took it over. Its later records are the thread's own runs. */
function historyBefore(
  thread: AgentSessionScanner.AgentSessionThread,
  takeover: DateTime.DateTime | undefined,
): AgentSessionScanner.AgentSessionThread {
  if (takeover === undefined) return thread;
  const before = (at: string) => DateTime.isLessThan(dateTime(at), takeover);
  const firstLater = thread.messages.findIndex((message) => !before(message.createdAt));
  const messageCount = firstLater === -1 ? thread.messages.length : firstLater;
  const firstLaterActivity = thread.activities.findIndex(
    (entry) =>
      entry.position > messageCount ||
      (entry.position === messageCount && !before(entry.startedAt)),
  );
  return {
    ...thread,
    messages: thread.messages.slice(0, messageCount),
    activities:
      firstLaterActivity === -1
        ? thread.activities
        : thread.activities.slice(0, firstLaterActivity),
  };
}

const make = Effect.gen(function* () {
  const scanner = yield* AgentSessionScanner.AgentSessionScanner;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const ceiling = settingsService.managedPolicy?.limits?.maxRuntimeMode;
  const importRecentAgentThreads = Effect.fn("importRecentAgentThreadsV2")(function* (
    input: AgentSessionImportInput,
  ) {
    const project = yield* projects.getById(input.projectId).pipe(
      Effect.mapError((cause) => new AgentSessionScanError({ operation: "read-projects", cause })),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(new AgentSessionImportProjectNotFoundError({ projectId: input.projectId })),
          onSome: Effect.succeed,
        }),
      ),
    );
    if (
      input.expectedWorkspaceRoot !== undefined &&
      normalizeProjectPathForComparison(project.workspaceRoot) !==
        normalizeProjectPathForComparison(input.expectedWorkspaceRoot)
    ) {
      return yield* new AgentSessionImportProjectChangedError({ projectId: input.projectId });
    }
    // Imports run in full access, except under a policy ceiling: then in the project's default,
    // which the policy keeps under it, so imported threads never sit above the ceiling.
    const runtimeMode =
      ceiling === undefined
        ? DEFAULT_RUNTIME_MODE
        : yield* settingsService.getSettings.pipe(
            Effect.mapError(
              (cause) => new AgentSessionScanError({ operation: "read-settings", cause }),
            ),
            Effect.map((settings) => {
              const mode = resolveProjectSettings(settings, input.projectId, project).settings
                .defaultRuntimeMode;
              return isRuntimeModeAbove(mode, ceiling) ? ceiling : mode;
            }),
          );
    const runtimeRows = yield* runtimes
      .list()
      .pipe(
        Effect.mapError(
          (cause) => new AgentSessionScanError({ operation: "read-projects", cause }),
        ),
      );
    // The thread's project owns its transcripts: a linked worktree import records the worktree as cwd.
    // A deleted thread's transcripts are not imported any more, so the scan reads them again.
    const completedSources = (yield* Effect.forEach(runtimeRows, (runtime) => {
      const imported = AgentSessionScanner.decodeImportedTranscriptPayload(
        runtime.runtimePayload,
      ).pipe(Option.flatMapNullishOr((payload) => payload.importedTranscripts));
      if (Option.isNone(imported) || imported.value.length === 0) return Effect.succeed([]);
      return orchestrator.getThreadRecords(runtime.threadId, []).pipe(
        Effect.map(({ thread }) =>
          thread.projectId === input.projectId && thread.deletedAt === null ? imported.value : [],
        ),
        Effect.catch((cause) =>
          isProjectionStoreThreadNotFoundError(cause.cause)
            ? Effect.succeed([])
            : Effect.fail(new AgentSessionScanError({ operation: "read-projects", cause })),
        ),
      );
    })).flat();
    const outcomes = scanner.recentThreads(project.workspaceRoot, completedSources);
    const importedThreadIds = new Set<ThreadId>();
    let importedCount = 0;
    let emptyCount = 0;
    const skippedByReason = new Map<AgentSessionImportSkipReason, number>();
    const skip = (reason: AgentSessionImportSkipReason) => {
      skippedByReason.set(reason, (skippedByReason.get(reason) ?? 0) + 1);
    };

    yield* Stream.runForEach(outcomes, (outcome) =>
      Effect.gen(function* () {
        if (outcome._tag === "Skipped") {
          if (outcome.reason === "empty") emptyCount += 1;
          else skip(outcome.reason);
          return;
        }
        const source = outcome.source;
        const threadId = importThreadId(source.providerInstanceId, source.providerSessionId);
        if (outcome._tag === "AlreadyImported") {
          importedThreadIds.add(threadId);
          return;
        }
        if (outcome._tag === "Duplicate") {
          if (importedThreadIds.has(threadId)) {
            yield* runtimes.recordImportedTranscript({ threadId, source }).pipe(Effect.ignore);
          }
          return;
        }

        const imported = yield* Effect.gen(function* () {
          const thread = outcome.thread;
          if (
            thread.source === "claudeAgent" &&
            !CLAUDE_SESSION_ID_PATTERN.test(thread.providerSessionId)
          ) {
            return yield* new AgentSessionUnresumableSessionError({
              source: thread.source,
              providerSessionId: thread.providerSessionId,
            });
          }
          const driver = ProviderDriverKind.make(thread.source);
          // Pi resumes by session file path; its session UUID only names the thread.
          const nativeThreadId =
            thread.source === "pi" ? source.filePath : thread.providerSessionId;
          const persistRuntime = runtimes.upsert(
            {
              threadId,
              providerName: driver,
              providerInstanceId: thread.providerInstanceId,
              adapterKey: driver,
              runtimeMode,
              status: "stopped",
              lastSeenAt: thread.updatedAt,
              resumeCursor:
                thread.source === "claudeAgent"
                  ? { threadId, resume: thread.providerSessionId }
                  : { threadId: nativeThreadId },
              runtimePayload: { cwd: outcome.worktree?.path ?? project.workspaceRoot },
            },
            { onConflict: "ignore" },
          );
          const existing = yield* Effect.option(orchestrator.getThreadRecords(threadId, []));
          if (Option.isSome(existing)) {
            const { thread: current } = existing.value;
            if (current.projectId !== input.projectId) {
              return yield* new AgentSessionThreadProjectConflictError({
                threadId,
                expectedProjectId: input.projectId,
                actualProjectId: current.projectId,
              });
            }
            if (current.historyOrigin !== "v1_import") {
              return yield* new AgentSessionThreadModifiedError({ threadId });
            }
          }
          if (Option.isSome(existing) && existing.value.thread.deletedAt === null) {
            const current = existing.value.thread;
            // Only a refresh adds history the thread does not hold yet, so only it counts as an import.
            const refreshHistory = outcome.refreshHistory && current.deletedAt === null;
            const truncated =
              thread.omittedMessageCount > 0
                ? [
                    historyTruncatedEvent({
                      threadId,
                      at: current.createdAt,
                      omittedMessageCount: thread.omittedMessageCount,
                    }),
                  ]
                : [];
            // A transcript can change after the import. A refresh rewrites the history before the
            // thread's first run; a thread without runs holds only imported history, so it takes a
            // changed transcript whole. Record the transcript only once the thread holds it.
            const recorded = yield* threadCommands.withLock(
              threadId,
              Effect.gen(function* () {
                const { messages: stored, runs } = yield* orchestrator.getThreadRecords(threadId, [
                  "messages",
                  "runs",
                ]);
                let history = thread;
                if (refreshHistory) {
                  const requested = runs.map((run) => run.requestedAt);
                  const takeover =
                    requested.length === 0
                      ? undefined
                      : requested.reduce((earliest, at) => DateTime.min(earliest, at));
                  history = historyBefore(thread, takeover);
                } else {
                  const unchanged =
                    stored.length === thread.messages.length &&
                    thread.messages.every(
                      (message, index) =>
                        stored[index]?.role === message.role &&
                        stored[index]?.text === message.text,
                    );
                  if (unchanged) return true;
                  if (runs.length > 0 || stored.length > thread.messages.length) return false;
                }
                // Same item ids as the first import, so its items are updated and moved, not duplicated.
                // The events themselves are new, and event ids must be unique in the store.
                const refreshId = yield* idAllocator.allocate.event({ threadId });
                yield* eventSink.write({
                  repositionTurnItems: true,
                  events: [...truncated, ...historyEvents(threadId, history)].map(
                    (event, index) => ({
                      ...event,
                      id: EventId.make(`${refreshId}:${index}`),
                    }),
                  ),
                });
                return true;
              }),
            );
            if (!recorded) return false;
            yield* persistRuntime;
            yield* runtimes.recordImportedTranscript({ threadId, source });
            importedThreadIds.add(threadId);
            return refreshHistory ? true : null;
          }

          const model = thread.model ?? DEFAULT_MODEL_BY_PROVIDER[driver] ?? DEFAULT_MODEL;
          const providerThreadId = idAllocator.derive.providerThread({
            driver,
            providerInstanceId: thread.providerInstanceId,
            nativeThreadId,
          });
          const createdAt = dateTime(thread.createdAt);
          const updatedAt = dateTime(thread.updatedAt);
          const appThread: OrchestrationV2AppThread = {
            createdBy: "system",
            creationSource: "server",
            id: threadId,
            projectId: input.projectId,
            title: thread.title.trim() === "" ? "Untitled thread" : thread.title,
            providerInstanceId: thread.providerInstanceId,
            modelSelection: {
              instanceId: thread.providerInstanceId,
              model,
              ...(thread.reasoningEffort === undefined
                ? {}
                : { options: [{ id: "reasoningEffort", value: thread.reasoningEffort }] }),
            },
            runtimeMode,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: (thread.worktree ?? outcome.worktree)?.branch ?? null,
            worktreePath: (thread.worktree ?? outcome.worktree)?.path ?? null,
            linkedPullRequest: null,
            branchPullRequest: null,
            activeProviderThreadId: providerThreadId,
            historyOrigin: "v1_import",
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: threadId,
            },
            forkedFrom: null,
            createdAt,
            updatedAt,
            archivedAt: null,
            settledOverride: "settled",
            settledAt: updatedAt,
            unsettledAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            pinnedAt: null,
            pinOrderKey: null,
            activeOrderKey: null,
            lastVisitedAt: null,
            deletedAt: null,
          };
          const providerThread: OrchestrationV2ProviderThread = {
            id: providerThreadId,
            driver,
            providerInstanceId: thread.providerInstanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver,
              nativeId: nativeThreadId,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [],
            createdAt,
            updatedAt,
          };

          const nativeOwner = {
            ...providerThread,
            ...(outcome.continuedIn === undefined
              ? {}
              : {
                  continuations: {
                    nativeIds: outcome.continuedIn,
                    // A fork imported as its own thread is a separate conversation, not a
                    // T3 thread that rewound this one.
                    ownersToIgnore: outcome.continuedIn.map((sessionId) =>
                      importThreadId(thread.providerInstanceId, sessionId),
                    ),
                  },
                }),
          };
          const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
            {
              id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${threadId}:created`),
              type: "thread.created",
              threadId,
              providerInstanceId: thread.providerInstanceId,
              occurredAt: createdAt,
              payload: appThread,
            },
            ...(thread.omittedMessageCount > 0
              ? [
                  historyTruncatedEvent({
                    threadId,
                    at: createdAt,
                    omittedMessageCount: thread.omittedMessageCount,
                  }),
                ]
              : []),
            ...historyEvents(threadId, thread),
            {
              id: EventId.make(`${IMPORT_EVENT_PREFIX}:provider-thread:${providerThreadId}`),
              type: "provider-thread.updated",
              threadId,
              driver,
              providerInstanceId: thread.providerInstanceId,
              occurredAt: updatedAt,
              payload: providerThread,
            },
          ];
          // A deleted thread comes back as its transcript alone. Finish its purge, then create
          // it again in the tombstone: clients reload a thread whose replay holds a creation.
          const committed = Option.isNone(existing)
            ? yield* eventSink.write({ unlessNativeThreadOwned: nativeOwner, events })
            : yield* threadCommands.withLock(
                threadId,
                Effect.gen(function* () {
                  yield* maintenance.purgeDeletedThread(threadId);
                  // The purge leaves a thread that a live fork still shows or that queued teardown
                  // still reads; its title marks one that ran. That teardown works by thread id,
                  // so it must not find the thread restored.
                  const kept = yield* orchestrator.getThreadRecords(threadId, []);
                  if (
                    kept.thread.deletedAt === null ||
                    kept.thread.title !== ProjectionMaintenance.DELETED_THREAD_TITLE
                  ) {
                    return null;
                  }
                  // The tombstone keeps the first import's creation event, and its id with it.
                  return yield* eventSink.write({
                    unlessNativeThreadOwned: nativeOwner,
                    events: yield* Effect.forEach(events, (event) =>
                      Effect.map(idAllocator.allocate.event({ threadId }), (id) => ({
                        ...event,
                        id,
                      })),
                    ),
                  });
                }),
              );
          if (committed === null) return false;
          if (committed.length === 0) return null;
          yield* persistRuntime;
          yield* runtimes.recordImportedTranscript({ threadId, source });
          return true;
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not import an agent session", {
              provider: outcome.thread.source,
              sessionId: outcome.thread.providerSessionId,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
        if (imported === true) {
          importedThreadIds.add(threadId);
          importedCount += 1;
        } else if (imported === false) {
          skip("failed");
        }
      }),
    );

    const skippedReasons = Array.from(skippedByReason, ([reason, count]) => ({ reason, count }));
    return {
      importedCount,
      skippedCount: skippedReasons.reduce((total, { count }) => total + count, 0),
      ...(emptyCount > 0 ? { emptyCount } : {}),
      ...(skippedReasons.length > 0 ? { skippedReasons } : {}),
    } satisfies AgentSessionImportResult;
  });

  /**
   * Loading a native session replays its history only into the adapter's own
   * snapshot, so copy that snapshot into the thread as run-less history. The
   * `v1_import` origin keeps it in forks and marks the import done, so a call
   * after a failed read repairs the thread and any later call does nothing.
   */
  const importNativeHistory = Effect.fn("importNativeHistoryV2")(function* (input: {
    readonly threadId: ThreadId;
    readonly workspaceRoot: string;
  }) {
    const pendingThread = Effect.map(
      orchestrator.getThreadRecords(input.threadId, ["providerThreads", "runs"]),
      (records) =>
        isNativeHistoryPending({
          historyOrigin: records.thread.historyOrigin,
          hasRun: records.runs.length > 0,
        })
          ? records
          : null,
    );
    // Thread commands write whole thread rows, so hold their lock from the
    // re-read through the write to keep both this marker and their changes.
    const commit = (messages: ReadonlyArray<HistoryMessage>) =>
      threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          const current = yield* pendingThread;
          if (current === null) return 0;
          yield* eventSink.write({
            events: [
              ...messages.flatMap((message, index) =>
                messageEvents({ threadId: input.threadId, index, ordinal: index + 1, message }),
              ),
              {
                id: EventId.make(`${IMPORT_EVENT_PREFIX}:thread:${input.threadId}:native-history`),
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: current.thread.providerInstanceId,
                occurredAt: yield* DateTime.now,
                payload: { ...current.thread, historyOrigin: "v1_import" },
              },
            ],
          });
          return messages.length;
        }),
      );
    const records = yield* pendingThread;
    if (records === null) return 0;
    const { thread, providerThreads } = records;
    const providerThread = providerThreads.find(
      (candidate) => candidate.appThreadId === input.threadId && candidate.nativeThreadRef !== null,
    );
    const nativeThreadId = providerThread?.nativeThreadRef?.nativeId;
    if (providerThread === undefined || nativeThreadId == null) return 0;
    const providerSessionId = yield* idAllocator.allocate.providerSession({
      providerInstanceId: providerThread.providerInstanceId,
      threadId: input.threadId,
    });
    // The registry admits this open against sign-in changes, like any other open.
    const adapter = yield* registry.get(thread.modelSelection.instanceId);
    const snapshot = yield* adapter
      .openSession({
        threadId: input.threadId,
        providerSessionId,
        modelSelection: thread.modelSelection,
        runtimePolicy: {
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          cwd: thread.worktreePath ?? input.workspaceRoot,
        },
        initialNativeThreadId: nativeThreadId,
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
      })
      .pipe(
        Effect.flatMap((session) => session.readThreadSnapshot({ providerThread })),
        Effect.timeout(NATIVE_HISTORY_READ_TIMEOUT),
        Effect.scoped,
      );
    const reasoningIds = new Set(snapshot.reasoningMessageIds);
    const messages = snapshot.messages.flatMap((message) =>
      (message.role === "user" || message.role === "assistant") && message.text.trim() !== ""
        ? [
            {
              role: reasoningIds.has(message.id) ? ("reasoning" as const) : message.role,
              text: message.text,
              createdAt: DateTime.formatIso(message.createdAt),
            },
          ]
        : [],
    );
    // Loading the session can take a while, and the thread is usable meanwhile.
    return yield* commit(messages);
  });

  return { importRecentAgentThreads, importNativeHistory };
});

type AgentSessionImporterShape = Effect.Success<typeof make>;

export class AgentSessionImporter extends Context.Service<
  AgentSessionImporter,
  AgentSessionImporterShape
>()("t3/project/AgentSessionImporter") {}

export const layer = Layer.effect(AgentSessionImporter, make);
