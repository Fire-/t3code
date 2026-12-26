import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type NodeId,
  ProjectId,
  type RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as ChildApprovals from "./ChildApprovals.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = DelegatedTaskQuestionReactor.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "child-approvals" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-child-approvals-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

/** A thread with a run in progress, so a wake to it is queued behind that run. */
const startThread = Effect.fn("startThread")(function* (name: string, role: string, title: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:${name}-${role}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create-${name}-${role}`),
    threadId,
    projectId: ProjectId.make(`project:${name}`),
    title,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`start-${name}-${role}`),
    threadId,
    messageId: MessageId.make(`message:${name}-${role}`),
    text: `Work on ${title}`,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  return { threadId, run: (yield* projections.getThreadProjection(threadId)).runs[0]! };
});

const openRequest = Effect.fn("openRequest")(function* (
  name: string,
  threadId: ThreadId,
  run: { readonly id: RunId; readonly rootNodeId: NodeId | null },
  options: { readonly kind?: "command" | "user_input"; readonly withItem?: boolean } = {},
) {
  const eventSink = yield* EventSink.EventSinkV2;
  const kind = options.kind ?? "command";
  const now = yield* DateTime.now;
  const requestId = RuntimeRequestId.make(`request:${name}`);
  const item = {
    id: EventId.make(`event:${name}-item`),
    type: "turn-item.updated",
    threadId,
    runId: run.id,
    nodeId: run.rootNodeId!,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`item:${name}`),
      threadId,
      runId: run.id,
      nodeId: run.rootNodeId!,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 50,
      status: "waiting",
      title: "Execute",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "approval_request",
      requestId,
      requestKind: "command",
      prompt: "pnpm run fmt",
      reason: "Reflow the source files (risk: low)",
    },
  } satisfies OrchestrationV2DomainEvent;
  const request = {
    id: EventId.make(`event:${name}-request`),
    type: "runtime-request.updated",
    threadId,
    runId: run.id,
    occurredAt: now,
    payload: {
      id: requestId,
      nodeId: run.rootNodeId!,
      providerTurnId: null,
      nativeRequestRef: null,
      kind,
      status: "pending",
      responseCapability: { type: "message" },
      createdAt: now,
      resolvedAt: null,
    },
  } satisfies OrchestrationV2DomainEvent;
  const withItem = kind === "command" && options.withItem !== false;
  yield* eventSink.write({ events: withItem ? [item, request] : [request] });
  return { requestId, request, item };
});

const setup = Effect.fn("setup")(function* (
  name: string,
  options: { readonly withItem?: boolean } = {},
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const { threadId: parentThreadId, run: parentRun } = yield* startThread(name, "parent", "Parent");
  yield* orchestrator.dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make(`delegate-${name}`),
    parentThreadId,
    parentRunId: parentRun.id,
    parentNodeId: parentRun.rootNodeId!,
    task: "Tidy the repository",
    completionWake: "settled_only",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "agent",
    creationSource: "mcp",
  });
  const task = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
  const childThreadId = task.childThreadId!;
  const childRun = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs[0]!;
  const { requestId, request, item } = yield* openRequest(name, childThreadId, childRun, options);
  return {
    orchestrator,
    projections,
    parentThreadId,
    parentRun,
    childThreadId,
    requestId,
    request,
    item,
  };
});

const wakesOf = (projections: ProjectionStore.ProjectionStoreV2["Service"], threadId: ThreadId) =>
  projections
    .getThreadProjection(threadId)
    .pipe(
      Effect.map(({ messages }) =>
        messages.filter((message) => message.notification !== undefined),
      ),
    );

const setupSupervised = Effect.fn("setupSupervised")(function* (
  name: string,
  kind: "command" | "user_input" = "command",
) {
  const lead = yield* startThread(name, "lead", "Lead");
  const supervised = yield* startThread(name, "supervised", "Upgrades");
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.supervisor.set",
    commandId: CommandId.make(`supervise-${name}`),
    threadId: supervised.threadId,
    supervisorThreadId: lead.threadId,
  });
  const opened = yield* openRequest(name, supervised.threadId, supervised.run, { kind });
  return { leadThreadId: lead.threadId, supervisedThreadId: supervised.threadId, ...opened };
});

it.effect("wakes the supervisor of a thread nobody delegated, and cancels it once answered", () =>
  Effect.gen(function* () {
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { leadThreadId, supervisedThreadId, requestId, request } =
      yield* setupSupervised("supervised");
    yield* reactor.handle(request);
    yield* reactor.handle(request);
    const wakes = yield* wakesOf(projections, leadThreadId);
    assert.equal(wakes.length, 1);
    for (const expected of [
      '"Upgrades"',
      "which you supervise",
      `requestId ${requestId}`,
      "command",
      "pnpm run fmt",
      "Reflow the source files (risk: low)",
      `"action":"deny","threadId":"${supervisedThreadId}","requestId":"${requestId}"`,
      `"action":"escalate"`,
      "Only the user can approve",
    ]) {
      assert.include(wakes[0]!.text, expected);
    }
    assert.equal(wakes[0]!.notification?.summary, 'Supervised thread "Upgrades" needs approval');

    const wakeRunStatus = projections
      .getThreadRecords(leadThreadId, ["runs"])
      .pipe(
        Effect.map(({ runs }) => runs.find((run) => run.userMessageId === wakes[0]!.id)?.status),
      );
    assert.equal(yield* wakeRunStatus, "queued");
    const resolved = {
      ...request,
      id: EventId.make("event:supervised-resolved"),
      payload: {
        ...request.payload,
        status: "resolved" as const,
        resolvedAt: yield* DateTime.now,
        decision: "accept" as const,
      },
    };
    yield* eventSink.write({ events: [resolved] });
    yield* reactor.handle(resolved);
    assert.notEqual(yield* wakeRunStatus, "queued");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("wakes the supervisor about a question with the call that answers it", () =>
  Effect.gen(function* () {
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { leadThreadId, supervisedThreadId, requestId, request } = yield* setupSupervised(
      "supervised-question",
      "user_input",
    );
    yield* reactor.handle(request);
    const wakes = yield* wakesOf(projections, leadThreadId);
    assert.equal(wakes.length, 1);
    for (const expected of [
      "which you supervise",
      `"action":"read","threadId":"${supervisedThreadId}","requestId":"${requestId}"`,
      `"action":"respond"`,
    ]) {
      assert.include(wakes[0]!.text, expected);
    }
    assert.equal(wakes[0]!.notification?.summary, 'Supervised thread "Upgrades" has a question');
  }).pipe(Effect.provide(layerTest)),
);

it.effect("moves supervisors from the associations file onto threads that never had one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const lead = yield* startThread("import", "lead", "Lead");
    const cleared = yield* startThread("import", "cleared", "Cleared");
    const linked = yield* startThread("import", "linked", "Linked");
    yield* orchestrator.dispatch({
      type: "thread.supervisor.set",
      commandId: CommandId.make("import-clear"),
      threadId: cleared.threadId,
      supervisorThreadId: null,
    });
    const link = { supervisor: { threadId: lead.threadId } };
    yield* fs.writeFileString(
      path.join(stateDir, "thread-associations.json"),
      JSON.stringify({ missing: link, [cleared.threadId]: link, [linked.threadId]: link }),
    );
    const imported = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) => event.type === "thread.tags-updated" && event.threadId === linked.threadId,
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* reactor.start();
    yield* Fiber.join(imported);

    assert.equal((yield* projections.getThread(linked.threadId)).supervisorThreadId, lead.threadId);
    assert.isNull((yield* projections.getThread(cleared.threadId)).supervisorThreadId);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("leaves a delegated child's approval to its parent even with a supervisor set", () =>
  Effect.gen(function* () {
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const { orchestrator, projections, parentThreadId, childThreadId, request } =
      yield* setup("delegated-supervised");
    const lead = yield* startThread("delegated-supervised", "lead", "Lead");
    yield* orchestrator.dispatch({
      type: "thread.supervisor.set",
      commandId: CommandId.make("supervise-delegated"),
      threadId: childThreadId,
      supervisorThreadId: lead.threadId,
    });
    yield* reactor.handle(request);
    assert.equal((yield* wakesOf(projections, parentThreadId)).length, 1);
    assert.equal((yield* wakesOf(projections, lead.threadId)).length, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("wakes the parent with everything it needs to answer a child's approval", () =>
  Effect.gen(function* () {
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const { projections, parentThreadId, requestId, request } = yield* setup("wake");
    yield* reactor.handle(request);
    yield* reactor.handle(request);
    const wakes = yield* wakesOf(projections, parentThreadId);
    assert.equal(wakes.length, 1);
    const text = wakes[0]!.text;
    for (const expected of [
      "Tidy the repository",
      `requestId ${requestId}`,
      "command",
      "pnpm run fmt",
      "Reflow the source files (risk: low)",
      `"action":"deny"`,
      `"action":"escalate"`,
      "Only the user can approve",
    ]) {
      assert.include(text, expected);
    }
    assert.equal(
      wakes[0]!.notification?.summary,
      'Delegated task "Tidy the repository" needs approval',
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("wakes a settled parent about a child's approval", () =>
  Effect.gen(function* () {
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const eventSink = yield* EventSink.EventSinkV2;
    const { orchestrator, projections, parentThreadId, parentRun, request } =
      yield* setup("settled");
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("event:settled-parent-completed"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRun.id,
          occurredAt: now,
          payload: { ...parentRun, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle-parent"),
      threadId: parentThreadId,
    });
    yield* reactor.handle(request);
    assert.equal((yield* wakesOf(projections, parentThreadId)).length, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("lets only the direct parent deny, never approve, and the first answer wins", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, parentThreadId, childThreadId, requestId } =
      yield* setup("deny");
    const answer = (
      callerThreadId: ThreadId | undefined,
      action: ChildApprovals.ChildApprovalAction,
      id: string,
      supervisorThreadId?: ThreadId,
    ) =>
      ChildApprovals.answerChildApproval(orchestrator, {
        commandId: CommandId.make(id),
        callerThreadId,
        supervisorThreadId,
        childThreadId,
        requestId,
        action,
      }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );

    assert.include(
      yield* answer(ThreadId.make("thread:stranger"), { type: "deny", note: "no" }, "a"),
      "Only the thread that delegated",
    );
    // A delegated child's approvals belong to its parent, whatever supervisor it was given.
    const stranger = ThreadId.make("thread:stranger");
    assert.include(
      yield* answer(stranger, { type: "deny", note: "no" }, "a2", stranger),
      "Only the thread that delegated",
    );
    assert.include(
      yield* answer(undefined, { type: "deny", note: "no" }, "b"),
      "Only the thread that delegated",
    );
    assert.include(yield* answer(parentThreadId, { type: "deny", note: "  " }, "c"), "note");
    // An approve decision has no shape here; a forged one is refused too.
    assert.include(
      yield* answer(parentThreadId, { type: "approve" } as never, "d"),
      "Only the user can approve",
    );

    const denied = yield* ChildApprovals.answerChildApproval(orchestrator, {
      commandId: CommandId.make("deny-1"),
      callerThreadId: parentThreadId,
      childThreadId,
      requestId,
      action: { type: "deny", note: "Use the repo's lint script instead." },
    });
    assert.equal(denied.status, "denied");
    const child = yield* projections.getThreadRecords(childThreadId, [
      "runtimeRequests",
      "messages",
    ]);
    const resolved = child.runtimeRequests.find((request) => request.id === requestId)!;
    assert.equal(resolved.status, "resolved");
    assert.equal(resolved.decision, "decline");
    assert.isTrue(
      child.messages.some((message) =>
        message.text.includes("Use the repo's lint script instead."),
      ),
    );
    assert.include(
      yield* answer(parentThreadId, { type: "deny", note: "again" }, "e"),
      "already answered",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("lets the supervisor of a thread nobody delegated deny or escalate, never approve", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { leadThreadId, supervisedThreadId, requestId } =
      yield* setupSupervised("supervised-answer");
    const answer = (
      callerThreadId: ThreadId,
      supervisorThreadId: ThreadId | undefined,
      action: ChildApprovals.ChildApprovalAction,
      id: string,
    ) =>
      ChildApprovals.answerChildApproval(orchestrator, {
        commandId: CommandId.make(id),
        callerThreadId,
        supervisorThreadId,
        childThreadId: supervisedThreadId,
        requestId,
        action,
      });
    const refusal = (...args: Parameters<typeof answer>) =>
      answer(...args).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );

    assert.include(
      yield* refusal(
        ThreadId.make("thread:stranger"),
        leadThreadId,
        { type: "deny", note: "no" },
        "s-a",
      ),
      "or the one that supervises it",
    );
    assert.include(
      yield* refusal(leadThreadId, undefined, { type: "deny", note: "no" }, "s-b"),
      "or the one that supervises it",
    );
    assert.include(
      yield* refusal(leadThreadId, leadThreadId, { type: "approve" } as never, "s-c"),
      "Only the user can approve",
    );

    const escalated = yield* answer(
      leadThreadId,
      leadThreadId,
      { type: "escalate", recommendation: "deny", why: "Formatting can wait for review." },
      "s-escalate",
    );
    assert.equal(escalated.status, "escalated");
    const pending = (yield* projections.getThreadRecords(supervisedThreadId, ["runtimeRequests"]))
      .runtimeRequests[0]!;
    assert.equal(pending.status, "pending");
    assert.deepInclude(pending.escalation, { byThreadId: leadThreadId, byTitle: "Lead" });

    const denied = yield* answer(
      leadThreadId,
      leadThreadId,
      { type: "deny", note: "Run the formatter in CI instead." },
      "s-deny",
    );
    assert.equal(denied.status, "denied");
    const supervised = yield* projections.getThreadRecords(supervisedThreadId, [
      "runtimeRequests",
      "messages",
    ]);
    assert.equal(supervised.runtimeRequests[0]!.decision, "decline");
    assert.isTrue(
      supervised.messages.some(
        (message) =>
          message.text ===
          "Denied by the thread that supervises this one: Run the formatter in CI instead.",
      ),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("escalation keeps the request pending for the user, who answers first", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, parentThreadId, childThreadId, requestId } =
      yield* setup("escalate");
    const escalated = yield* ChildApprovals.answerChildApproval(orchestrator, {
      commandId: CommandId.make("escalate-1"),
      callerThreadId: parentThreadId,
      childThreadId,
      requestId,
      action: { type: "escalate", recommendation: "approve", why: "It only reflows files." },
    });
    assert.equal(escalated.status, "escalated");
    const pending = (yield* projections.getThreadRecords(childThreadId, ["runtimeRequests"]))
      .runtimeRequests[0]!;
    assert.equal(pending.status, "pending");
    assert.deepInclude(pending.escalation, {
      byThreadId: parentThreadId,
      byTitle: "Parent",
      recommendation: "approve",
      why: "It only reflows files.",
    });

    yield* orchestrator.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make("user-answers"),
      threadId: childThreadId,
      requestId,
      decision: "decline",
    });
    const late = yield* ChildApprovals.answerChildApproval(orchestrator, {
      commandId: CommandId.make("deny-late"),
      callerThreadId: parentThreadId,
      childThreadId,
      requestId,
      action: { type: "deny", note: "too late" },
    }).pipe(Effect.flip);
    assert.include(late.message, "already answered");
    const after = (yield* projections.getThreadRecords(childThreadId, ["runtimeRequests"]))
      .runtimeRequests[0]!;
    assert.equal(after.decision, "decline");
    assert.equal(after.status, "resolved");
    assert.equal(after.escalation?.recommendation, "approve");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("queues a deny note to start a new turn once the declined run ends", () =>
  Effect.gen(function* () {
    const { orchestrator, projections, parentThreadId, childThreadId, requestId } =
      yield* setup("deny-queued");
    // A provider without native feedback can end the run on a decline, so a steered note is lost.
    const denied = yield* ChildApprovals.answerChildApproval(orchestrator, {
      commandId: CommandId.make("deny-queued-1"),
      callerThreadId: parentThreadId,
      childThreadId,
      requestId,
      action: { type: "deny", note: "Use the lint script." },
    });
    assert.equal(denied.noteDelivery, "queued");
    const child = yield* projections.getThreadRecords(childThreadId, ["runs", "messages"]);
    const note = child.messages.find((message) => message.text.includes("Use the lint script."));
    assert.isDefined(note);
    const queued = child.runs.filter((run) => run.status === "queued");
    assert.deepEqual(
      queued.map((run) => run.userMessageId),
      [note!.id],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("waits for the approval item when the request is projected first", () =>
  Effect.gen(function* () {
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const eventSink = yield* EventSink.EventSinkV2;
    const { projections, parentThreadId, request, item } = yield* setup("race", {
      withItem: false,
    });
    const wake = yield* Effect.forkChild(reactor.handle(request));
    yield* TestClock.adjust("100 millis");
    yield* eventSink.write({ events: [item] });
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(wake);
    const wakes = yield* wakesOf(projections, parentThreadId);
    assert.equal(wakes.length, 1);
    assert.include(wakes[0]!.text, "pnpm run fmt");
    assert.include(wakes[0]!.text, "Reflow the source files (risk: low)");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps an escalation when the provider updates or resolves the request", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const { orchestrator, projections, parentThreadId, childThreadId, requestId, request } =
      yield* setup("escalate-kept");
    yield* ChildApprovals.answerChildApproval(orchestrator, {
      commandId: CommandId.make("escalate-kept-1"),
      callerThreadId: parentThreadId,
      childThreadId,
      requestId,
      action: { type: "escalate", recommendation: "approve", why: "It only reflows files." },
    });
    const escalation = {
      byThreadId: parentThreadId,
      byTitle: "Parent",
      recommendation: "approve" as const,
      why: "It only reflows files.",
    };
    // Adapters re-send the request from their own copy, which never had the escalation.
    yield* eventSink.write({
      events: [{ ...request, id: EventId.make("event:escalate-kept-resend") }],
    });
    const snapshot = yield* projections.getThreadProjection(childThreadId);
    assert.deepEqual(
      snapshot.runtimeRequests.find((candidate) => candidate.id === requestId)?.escalation,
      escalation,
    );
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          ...request,
          id: EventId.make("event:escalate-kept-resolved"),
          payload: { ...request.payload, status: "resolved", resolvedAt: now, decision: "accept" },
        },
      ],
    });
    const resolved = (yield* projections.getThreadRecords(childThreadId, ["runtimeRequests"]))
      .runtimeRequests[0]!;
    assert.equal(resolved.status, "resolved");
    assert.deepEqual(resolved.escalation, escalation);
  }).pipe(Effect.provide(layerTest)),
);
