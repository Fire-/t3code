import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderFailure,
} from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Quiescence from "@t3tools/shared/Quiescence";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderAutoRetryWorker from "./ProviderAutoRetryWorker.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const startMs = Date.parse("2026-07-01T09:00:00.000Z");
const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };
const retryableFailure = {
  class: "provider_error",
  message: "Provider overloaded upstream.",
  code: null,
  retryable: true,
} satisfies OrchestrationV2ProviderFailure;

const makeHarness = Effect.fnUntraced(function* (name: string) {
  const quiescence = Quiescence.makeController();
  const sweeps = new Map<string, Effect.Effect<void>>();
  const cwd = yield* checkpointWorkspace(`provider-auto-retry-${name}`);
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver,
    model: modelSelection.model,
    cwd,
    capabilities: ClaudeProviderCapabilities,
    turns,
    acceptsSteers: true,
  });
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: `t3-provider-auto-retry-${name}-`,
    name: `provider-auto-retry-${name}`,
    adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
    environmentDescriptor: descriptorOf(
      EnvironmentId.make(`environment:provider-auto-retry-${name}`),
      "Provider Auto Retry",
    ),
  }).pipe(Layer.provide(Layer.succeed(Quiescence.Quiescence, quiescence.tracker)));
  const layer = ProviderAutoRetryWorker.layer.pipe(
    Layer.provide(
      Layer.succeed(Scheduler.Scheduler, {
        register: <E, R>(schedulerName: string, work: Effect.Effect<void, E, R>) =>
          Effect.gen(function* () {
            const context = yield* Effect.context<R>();
            sweeps.set(schedulerName, work.pipe(Effect.provideContext(context), Effect.orDie));
          }),
      }),
    ),
    Layer.provideMerge(base),
  );
  return { quiescence, sweeps, cwd, turns, layer };
});

const watchDomainEvent = (
  orchestrator: Orchestrator.OrchestratorV2Shape,
  eventSink: EventSink.EventSinkV2Shape,
  predicate: (event: OrchestrationV2DomainEvent) => boolean,
) =>
  eventSink
    .latestSequence()
    .pipe(
      Effect.flatMap((afterSequence) =>
        orchestrator
          .streamDomainEventsFrom(afterSequence)
          .pipe(Stream.filter(predicate), Stream.take(1), Stream.runDrain, Effect.forkScoped),
      ),
    );

const settle = (
  worker: EffectWorker.OrchestrationEffectWorkerV2Shape,
  eventSink: EventSink.EventSinkV2Shape,
  quiescence: Quiescence.QuiescenceController,
) =>
  Effect.gen(function* () {
    let before = yield* eventSink.latestSequence();
    let stable = 0;
    while (stable < 2) {
      yield* worker.drain();
      yield* quiescence.awaitIdle;
      yield* Effect.yieldNow;
      const after = yield* eventSink.latestSequence();
      if (after === before && quiescence.isIdle()) stable += 1;
      else stable = 0;
      before = after;
    }
  });

const runSweep = (
  sweeps: Map<string, Effect.Effect<void>>,
  worker: EffectWorker.OrchestrationEffectWorkerV2Shape,
) =>
  Effect.gen(function* () {
    const sweep = sweeps.get("provider-auto-retry");
    assert.isDefined(sweep);
    yield* sweep!;
    yield* worker.drain();
  });

const waitForTurnRunning = (
  orchestrator: Orchestrator.OrchestratorV2Shape,
  eventSink: EventSink.EventSinkV2Shape,
  threadId: ThreadId,
) =>
  watchDomainEvent(
    orchestrator,
    eventSink,
    (event: OrchestrationV2DomainEvent) =>
      event.type === "provider-turn.updated" &&
      event.payload.status === "running" &&
      event.threadId === threadId,
  );

const createThread = (
  orchestrator: Orchestrator.OrchestratorV2Shape,
  threadId: ThreadId,
  cwd: string,
  suffix: string,
) =>
  orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}:${suffix}`),
    threadId,
    projectId: ProjectId.make(`project:${threadId}`),
    title: `Thread ${threadId}`,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: cwd,
    createdBy: "user",
    creationSource: "web",
  });

const sendMessage = (
  orchestrator: Orchestrator.OrchestratorV2Shape,
  threadId: ThreadId,
  text: string,
  suffix: string,
  senderThreadId?: ThreadId,
) =>
  orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`message:${threadId}:${suffix}`),
    threadId,
    messageId: MessageId.make(`message:${threadId}:${suffix}`),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    ...(senderThreadId === undefined
      ? { createdBy: "user", creationSource: "web" }
      : { createdBy: "agent", creationSource: "mcp", senderThreadId }),
  });

const startTurn = (
  orchestrator: Orchestrator.OrchestratorV2Shape,
  eventSink: EventSink.EventSinkV2Shape,
  worker: EffectWorker.OrchestrationEffectWorkerV2Shape,
  quiescence: Quiescence.QuiescenceController,
  threadId: ThreadId,
  text: string,
  suffix: string,
  senderThreadId?: ThreadId,
) =>
  Effect.gen(function* () {
    const running = yield* waitForTurnRunning(orchestrator, eventSink, threadId);
    yield* sendMessage(orchestrator, threadId, text, suffix, senderThreadId);
    yield* worker.drain();
    yield* Fiber.join(running);
    yield* settle(worker, eventSink, quiescence);
  });

const currentTurn = (
  orchestrator: Orchestrator.OrchestratorV2Shape,
  turns: ReadonlyArray<McpToolkitSupport.ScriptedStartedTurn>,
  threadId: ThreadId,
) =>
  Effect.gen(function* () {
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const run = projection.runs.findLast((candidate) => candidate.status === "running");
    assert.isDefined(run, "expected a running run");
    const providerTurn = projection.providerTurns.findLast(
      (candidate) => candidate.runAttemptId === run!.activeAttemptId,
    );
    assert.isDefined(providerTurn, "expected a running provider turn");
    const entry = turns.findLast((candidate) => candidate.turn.threadId === threadId);
    assert.isDefined(entry, "expected a started provider turn");
    return { run: run!, providerTurn: providerTurn!, entry: entry! };
  });

const sendProviderEvents = (
  entry: McpToolkitSupport.ScriptedStartedTurn,
  events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
) => Effect.forEach(events, (event) => Queue.offer(entry.events, event), { discard: true });

const failCurrentTurn = (
  orchestrator: Orchestrator.OrchestratorV2Shape,
  worker: EffectWorker.OrchestrationEffectWorkerV2Shape,
  eventSink: EventSink.EventSinkV2Shape,
  quiescence: Quiescence.QuiescenceController,
  turns: ReadonlyArray<McpToolkitSupport.ScriptedStartedTurn>,
  threadId: ThreadId,
  failure: OrchestrationV2ProviderFailure | null,
  status: "failed" | "interrupted" = "failed",
) =>
  Effect.gen(function* () {
    const { run, providerTurn, entry } = yield* currentTurn(orchestrator, turns, threadId);
    const failed = yield* watchDomainEvent(
      orchestrator,
      eventSink,
      (event: OrchestrationV2DomainEvent) =>
        event.type === "run.updated" &&
        event.threadId === threadId &&
        event.payload.id === run.id &&
        event.payload.status === status,
    );
    const now = yield* DateTime.now;
    yield* sendProviderEvents(entry, [
      {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...providerTurn, status, completedAt: now },
      },
      status === "failed"
        ? {
            type: "turn.terminal",
            driver,
            providerThreadId: providerTurn.providerThreadId,
            providerTurnId: providerTurn.id,
            runOrdinal: run.ordinal,
            failureItemOrdinal: 1,
            status: "failed",
            failure: failure!,
            threadDisposition: "reusable",
          }
        : {
            type: "turn.terminal",
            driver,
            providerThreadId: providerTurn.providerThreadId,
            providerTurnId: providerTurn.id,
            runOrdinal: run.ordinal,
            status: "interrupted",
            failure: null,
            threadDisposition: "reusable",
          },
    ]);
    yield* Fiber.join(failed);
    yield* settle(worker, eventSink, quiescence);
    return run.id;
  });

const completeCurrentTurn = (
  orchestrator: Orchestrator.OrchestratorV2Shape,
  worker: EffectWorker.OrchestrationEffectWorkerV2Shape,
  eventSink: EventSink.EventSinkV2Shape,
  quiescence: Quiescence.QuiescenceController,
  turns: ReadonlyArray<McpToolkitSupport.ScriptedStartedTurn>,
  threadId: ThreadId,
) =>
  Effect.gen(function* () {
    const { run, providerTurn, entry } = yield* currentTurn(orchestrator, turns, threadId);
    const completed = yield* watchDomainEvent(
      orchestrator,
      eventSink,
      (event: OrchestrationV2DomainEvent) =>
        event.type === "run.updated" &&
        event.threadId === threadId &&
        event.payload.id === run.id &&
        event.payload.status === "completed",
    );
    const now = yield* DateTime.now;
    yield* sendProviderEvents(entry, [
      {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...providerTurn, status: "completed", completedAt: now },
      },
      {
        type: "turn.terminal",
        driver,
        providerThreadId: providerTurn.providerThreadId,
        providerTurnId: providerTurn.id,
        runOrdinal: run.ordinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      },
    ]);
    yield* Fiber.join(completed);
    yield* settle(worker, eventSink, quiescence);
  });

it.effect(
  "retries retryable failures with the fixed schedule and stops after three automatic attempts",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const harness = yield* makeHarness("fixed-schedule");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:auto-retry-schedule");
        yield* createThread(orchestrator, threadId, harness.cwd, "create");
        yield* startTurn(
          orchestrator,
          eventSink,
          worker,
          harness.quiescence,
          threadId,
          "Do the work",
          "start",
        );

        let previousRunId = yield* failCurrentTurn(
          orchestrator,
          worker,
          eventSink,
          harness.quiescence,
          harness.turns,
          threadId,
          retryableFailure,
        );
        for (let attempt = 1 as 1 | 2 | 3; attempt <= 3; attempt++) {
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const pending = projection.thread.autoRetry;
          assert.isNotNull(pending);
          assert.equal(pending!.attempt, attempt);
          assert.equal(pending!.sourceRunId, previousRunId);
          const retryAtMs = Date.parse(pending!.retryAt);
          const currentMs = yield* Clock.currentTimeMillis;
          const delayMs = retryAtMs - currentMs;
          const bounds: Record<number, readonly [number, number]> = {
            1: [54_000, 66_000],
            2: [162_000, 198_000],
            3: [540_000, 660_000],
          };
          const [minDelay, maxDelay] = bounds[attempt]!;
          assert.isAtLeast(delayMs, minDelay);
          assert.isAtMost(delayMs, maxDelay);

          const runsBefore = projection.runs.length;
          const turnsBefore = harness.turns.length;
          yield* TestClock.adjust(`${delayMs - 1_000} millis`);
          yield* runSweep(harness.sweeps, worker);
          yield* settle(worker, eventSink, harness.quiescence);
          assert.equal((yield* orchestrator.getThreadProjection(threadId)).runs.length, runsBefore);
          assert.equal(harness.turns.length, turnsBefore);

          const running = yield* waitForTurnRunning(orchestrator, eventSink, threadId);
          yield* TestClock.adjust("1000 millis");
          yield* runSweep(harness.sweeps, worker);
          yield* Fiber.join(running);
          yield* settle(worker, eventSink, harness.quiescence);

          const retried = yield* orchestrator.getThreadProjection(threadId);
          const retryRun = retried.runs.findLast(
            (run) => run.autoRetryContinuationOfRunId !== undefined,
          );
          assert.isDefined(retryRun);
          assert.equal(retryRun!.autoRetryContinuationOfRunId, previousRunId);
          assert.equal(retryRun!.autoRetryAttempt, attempt);
          assert.isNull(retried.thread.autoRetry);
          const retryMessage = retried.messages.find((message) => message.runId === retryRun!.id);
          assert.equal(
            retryMessage?.role === "user" ? retryMessage.text : null,
            "Your previous turn stopped on a provider error (Provider overloaded upstream.), not on anything you did. Continue where you left off.",
          );

          previousRunId = yield* failCurrentTurn(
            orchestrator,
            worker,
            eventSink,
            harness.quiescence,
            harness.turns,
            threadId,
            retryableFailure,
          );
        }

        const finalProjection = yield* orchestrator.getThreadProjection(threadId);
        assert.isNull(finalProjection.thread.autoRetry);
        assert.equal(finalProjection.runs.length, 4);
        assert.equal(harness.turns.length, 4);
        const notices = finalProjection.turnItems.flatMap((item) =>
          item.type === "system_notice" && item.message.includes("Retrying automatically")
            ? [item.message]
            : [],
        );
        assert.deepEqual(
          notices.map((message) => message.match(/attempt (\d) of 3/)?.[1]),
          ["1", "2", "3"],
        );
        assert.isTrue(
          notices.every((message) => message.includes("Provider overloaded upstream.")),
        );
        assert.isTrue(notices.every((message) => /at \d{2}:\d{2} \(attempt/.test(message)));

        const runsBefore = finalProjection.runs.length;
        const turnsBefore = harness.turns.length;
        yield* TestClock.adjust("24 hours");
        yield* runSweep(harness.sweeps, worker);
        yield* settle(worker, eventSink, harness.quiescence);
        assert.equal((yield* orchestrator.getThreadProjection(threadId)).runs.length, runsBefore);
        assert.equal(harness.turns.length, turnsBefore);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("resets the automatic retry chain after a successful turn", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(startMs);
    const harness = yield* makeHarness("chain-reset");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:auto-retry-chain-reset");
      yield* createThread(orchestrator, threadId, harness.cwd, "create");
      yield* startTurn(
        orchestrator,
        eventSink,
        worker,
        harness.quiescence,
        threadId,
        "Do the work",
        "start",
      );
      yield* failCurrentTurn(
        orchestrator,
        worker,
        eventSink,
        harness.quiescence,
        harness.turns,
        threadId,
        retryableFailure,
      );
      const armed = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(armed.thread.autoRetry?.attempt, 1);
      const dueMs = Date.parse(armed.thread.autoRetry!.retryAt);
      const currentMs = yield* Clock.currentTimeMillis;
      const running = yield* waitForTurnRunning(orchestrator, eventSink, threadId);
      yield* TestClock.adjust(`${dueMs - currentMs} millis`);
      yield* runSweep(harness.sweeps, worker);
      yield* Fiber.join(running);
      yield* settle(worker, eventSink, harness.quiescence);
      yield* completeCurrentTurn(
        orchestrator,
        worker,
        eventSink,
        harness.quiescence,
        harness.turns,
        threadId,
      );
      const afterSuccess = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(afterSuccess.thread.autoRetry);
      assert.equal(
        afterSuccess.runs.findLast((run) => run.autoRetryContinuationOfRunId !== undefined)
          ?.autoRetryAttempt,
        1,
      );

      yield* startTurn(
        orchestrator,
        eventSink,
        worker,
        harness.quiescence,
        threadId,
        "A fresh request",
        "fresh",
      );
      yield* failCurrentTurn(
        orchestrator,
        worker,
        eventSink,
        harness.quiescence,
        harness.turns,
        threadId,
        retryableFailure,
      );
      const afterFreshFailure = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(afterFreshFailure.thread.autoRetry?.attempt, 1);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each(["message", "stop", "interrupt", "cancel", "archive", "model"] as const)(
  "cancels a pending automatic retry on %s",
  (action) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const harness = yield* makeHarness(`cancel-${action}`);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const threadId = ThreadId.make(`thread:auto-retry-cancel-${action}`);
        yield* createThread(orchestrator, threadId, harness.cwd, "create");
        yield* startTurn(
          orchestrator,
          eventSink,
          worker,
          harness.quiescence,
          threadId,
          "Do the work",
          "start",
        );
        yield* failCurrentTurn(
          orchestrator,
          worker,
          eventSink,
          harness.quiescence,
          harness.turns,
          threadId,
          retryableFailure,
        );
        assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.autoRetry);

        if (action === "message") {
          yield* startTurn(
            orchestrator,
            eventSink,
            worker,
            harness.quiescence,
            threadId,
            "Replace the retry",
            "replace",
          );
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.isNull(projection.thread.autoRetry);
          assert.equal(projection.runs.length, 2);
          assert.isUndefined(
            projection.runs.findLast((run) => run.status === "running")
              ?.autoRetryContinuationOfRunId,
          );
          yield* completeCurrentTurn(
            orchestrator,
            worker,
            eventSink,
            harness.quiescence,
            harness.turns,
            threadId,
          );
        } else if (action === "stop") {
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("cancel-stop"),
            threadId,
          });
          yield* settle(worker, eventSink, harness.quiescence);
          assert.isNull(
            (yield* orchestrator.getThreadProjection(threadId)).thread.autoRetry ?? null,
          );
        } else if (action === "interrupt") {
          const result = yield* threads.interruptThread({
            projectId: ProjectId.make(`project:${threadId}`),
            commandId: CommandId.make("cancel-interrupt"),
            threadId,
          });
          assert.equal(result.type, "interrupt_requested");
          yield* settle(worker, eventSink, harness.quiescence);
          assert.isNull(
            (yield* orchestrator.getThreadProjection(threadId)).thread.autoRetry ?? null,
          );
        } else if (action === "cancel") {
          const { thread } = yield* orchestrator.getThreadProjection(threadId);
          yield* orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("cancel-retry"),
            threadId,
            cancelAutoRetryOfRunId: thread.autoRetry!.sourceRunId,
          });
          yield* settle(worker, eventSink, harness.quiescence);
          const cancelled = yield* orchestrator.getThreadProjection(threadId);
          assert.isNull(cancelled.thread.autoRetry);
          assert.equal(cancelled.runs[0]?.status, "failed");
        } else if (action === "archive") {
          yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("cancel-archive"),
            threadId,
          });
          yield* settle(worker, eventSink, harness.quiescence);
          assert.isNull(
            (yield* orchestrator.getThreadProjection(threadId)).thread.autoRetry ?? null,
          );
        } else {
          yield* orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make("cancel-model"),
            threadId,
            modelSelection: { instanceId, model: "claude-test-2" },
          });
          yield* settle(worker, eventSink, harness.quiescence);
          assert.isNull(
            (yield* orchestrator.getThreadProjection(threadId)).thread.autoRetry ?? null,
          );
        }

        const runsBefore = (yield* orchestrator.getThreadProjection(threadId)).runs.length;
        const turnsBefore = harness.turns.length;
        yield* TestClock.adjust("24 hours");
        yield* runSweep(harness.sweeps, worker);
        yield* settle(worker, eventSink, harness.quiescence);
        assert.equal((yield* orchestrator.getThreadProjection(threadId)).runs.length, runsBefore);
        assert.equal(harness.turns.length, turnsBefore);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each(["usage_limit", "non_retryable", "interrupted"] as const)(
  "does not arm an automatic retry for %s failures",
  (failureKind) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const harness = yield* makeHarness(`exclude-${failureKind}`);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make(`thread:auto-retry-exclude-${failureKind}`);
        yield* createThread(orchestrator, threadId, harness.cwd, "create");
        yield* startTurn(
          orchestrator,
          eventSink,
          worker,
          harness.quiescence,
          threadId,
          "Do the work",
          "start",
        );
        if (failureKind === "interrupted") {
          yield* failCurrentTurn(
            orchestrator,
            worker,
            eventSink,
            harness.quiescence,
            harness.turns,
            threadId,
            null,
            "interrupted",
          );
        } else {
          yield* failCurrentTurn(
            orchestrator,
            worker,
            eventSink,
            harness.quiescence,
            harness.turns,
            threadId,
            failureKind === "usage_limit"
              ? {
                  class: "usage_limit",
                  message: "Provider usage limit reached.",
                  code: null,
                  retryable: true,
                  resetAt: null,
                }
              : { ...retryableFailure, retryable: false },
          );
        }
        assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.autoRetry ?? null);
        assert.equal(harness.turns.length, 1);
        yield* TestClock.adjust("24 hours");
        yield* runSweep(harness.sweeps, worker);
        yield* settle(worker, eventSink, harness.quiescence);
        assert.equal((yield* orchestrator.getThreadProjection(threadId)).runs.length, 1);
        assert.equal(harness.turns.length, 1);
      }).pipe(Effect.provide(harness.layer));
    }),
);

const failureNotices = (orchestrator: Orchestrator.OrchestratorV2Shape, threadId: ThreadId) =>
  orchestrator
    .getThreadProjection(threadId)
    .pipe(
      Effect.map((projection) =>
        projection.messages.filter((message) => message.notification !== undefined),
      ),
    );

it.effect("tells the sending thread once when its run fails and nothing retries it", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(startMs);
    const harness = yield* makeHarness("notice-rate-limit");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sender = ThreadId.make("thread:notice-sender");
      const target = ThreadId.make("thread:notice-target");
      yield* createThread(orchestrator, sender, harness.cwd, "create");
      yield* createThread(orchestrator, target, harness.cwd, "create");
      yield* startTurn(
        orchestrator,
        eventSink,
        worker,
        harness.quiescence,
        target,
        "Build the feature",
        "sent",
        sender,
      );
      const runId = yield* failCurrentTurn(
        orchestrator,
        worker,
        eventSink,
        harness.quiescence,
        harness.turns,
        target,
        { ...retryableFailure, message: "429 Rate limit exceeded", retryable: false },
      );

      const notices = yield* failureNotices(orchestrator, sender);
      assert.equal(notices.length, 1);
      const [notice] = notices;
      for (const part of [
        target,
        `"Thread ${target}"`,
        runId,
        "provider_error",
        "429 Rate limit exceeded",
        "Attempts made: 1.",
      ])
        assert.include(notice!.text, part);
      assert.equal(notice!.notification?.outcome, "failed");
      assert.deepEqual(notice!.notification?.threads, [{ threadId: target }]);
      const woken = yield* orchestrator.getThreadProjection(sender);
      assert.equal(woken.runs.length, 1);
      assert.equal(woken.runs[0]?.userMessageId, notice!.id);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("tells the sending thread only after the automatic retries run out", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(startMs);
    const harness = yield* makeHarness("notice-exhausted");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sender = ThreadId.make("thread:notice-exhausted-sender");
      const target = ThreadId.make("thread:notice-exhausted-target");
      yield* createThread(orchestrator, sender, harness.cwd, "create");
      yield* createThread(orchestrator, target, harness.cwd, "create");
      yield* startTurn(
        orchestrator,
        eventSink,
        worker,
        harness.quiescence,
        target,
        "Build the feature",
        "sent",
        sender,
      );
      const fail = failCurrentTurn(
        orchestrator,
        worker,
        eventSink,
        harness.quiescence,
        harness.turns,
        target,
        retryableFailure,
      );
      const firstRunId = yield* fail;
      for (let attempt = 1; attempt <= 3; attempt++) {
        assert.deepEqual(yield* failureNotices(orchestrator, sender), []);
        const pending = (yield* orchestrator.getThreadProjection(target)).thread.autoRetry;
        const running = yield* waitForTurnRunning(orchestrator, eventSink, target);
        yield* TestClock.adjust(
          `${Date.parse(pending!.retryAt) - (yield* Clock.currentTimeMillis)} millis`,
        );
        yield* runSweep(harness.sweeps, worker);
        yield* Fiber.join(running);
        yield* settle(worker, eventSink, harness.quiescence);
        yield* fail;
      }
      const notices = yield* failureNotices(orchestrator, sender);
      assert.equal(notices.length, 1);
      assert.include(notices[0]!.text, firstRunId);
      assert.include(notices[0]!.text, "Attempts made: 4.");
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each(["completed", "interrupted"] as const)(
  "sends the sending thread no failure notice when its run is %s",
  (ending) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const harness = yield* makeHarness(`notice-${ending}`);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sender = ThreadId.make(`thread:notice-${ending}-sender`);
        const target = ThreadId.make(`thread:notice-${ending}-target`);
        yield* createThread(orchestrator, sender, harness.cwd, "create");
        yield* createThread(orchestrator, target, harness.cwd, "create");
        yield* startTurn(
          orchestrator,
          eventSink,
          worker,
          harness.quiescence,
          target,
          "Build the feature",
          "sent",
          sender,
        );
        if (ending === "completed") {
          yield* completeCurrentTurn(
            orchestrator,
            worker,
            eventSink,
            harness.quiescence,
            harness.turns,
            target,
          );
        } else {
          yield* failCurrentTurn(
            orchestrator,
            worker,
            eventSink,
            harness.quiescence,
            harness.turns,
            target,
            null,
            "interrupted",
          );
        }
        assert.deepEqual(yield* failureNotices(orchestrator, sender), []);
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect.each(["cancel", "stop"] as const)(
  "tells the sending thread when the user drops its pending retry with %s",
  (action) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const harness = yield* makeHarness(`notice-dropped-${action}`);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sender = ThreadId.make(`thread:notice-dropped-${action}-sender`);
        const target = ThreadId.make(`thread:notice-dropped-${action}-target`);
        yield* createThread(orchestrator, sender, harness.cwd, "create");
        yield* createThread(orchestrator, target, harness.cwd, "create");
        yield* startTurn(
          orchestrator,
          eventSink,
          worker,
          harness.quiescence,
          target,
          "Build the feature",
          "sent",
          sender,
        );
        const runId = yield* failCurrentTurn(
          orchestrator,
          worker,
          eventSink,
          harness.quiescence,
          harness.turns,
          target,
          retryableFailure,
        );
        assert.deepEqual(yield* failureNotices(orchestrator, sender), []);
        yield* orchestrator.dispatch(
          action === "cancel"
            ? {
                type: "thread.metadata.update",
                commandId: CommandId.make("notice-cancel-retry"),
                threadId: target,
                cancelAutoRetryOfRunId: runId,
              }
            : {
                type: "thread.stop",
                commandId: CommandId.make("notice-stop-retry"),
                threadId: target,
              },
        );
        yield* settle(worker, eventSink, harness.quiescence);
        assert.isNull((yield* orchestrator.getThreadProjection(target)).thread.autoRetry);
        const notices = yield* failureNotices(orchestrator, sender);
        assert.equal(notices.length, 1);
        assert.include(notices[0]!.text, runId);
        assert.include(notices[0]!.text, "Its automatic retry was cancelled by the user.");
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("tells each thread whose message started or joined a failed run once", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(startMs);
    const harness = yield* makeHarness("notice-joined");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const starter = ThreadId.make("thread:notice-joined-starter");
      const joiner = ThreadId.make("thread:notice-joined-joiner");
      const target = ThreadId.make("thread:notice-joined-target");
      for (const threadId of [starter, joiner, target])
        yield* createThread(orchestrator, threadId, harness.cwd, "create");
      yield* startTurn(
        orchestrator,
        eventSink,
        worker,
        harness.quiescence,
        target,
        "Build the feature",
        "sent",
        starter,
      );
      const { run } = yield* currentTurn(orchestrator, harness.turns, target);
      for (const [suffix, senderThreadId] of [
        ["joined-1", joiner],
        ["joined-2", joiner],
        ["joined-3", starter],
      ] as const) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`message:${suffix}`),
          threadId: target,
          messageId: MessageId.make(`message:${suffix}`),
          text: "Also cover the edge case",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: run.id },
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId,
        });
        yield* settle(worker, eventSink, harness.quiescence);
      }
      yield* failCurrentTurn(
        orchestrator,
        worker,
        eventSink,
        harness.quiescence,
        harness.turns,
        target,
        { ...retryableFailure, message: "429 Rate limit exceeded", retryable: false },
      );
      for (const [sender, relation] of [
        [starter, "The run you started"],
        [joiner, "The run your message joined"],
      ] as const) {
        const notices = yield* failureNotices(orchestrator, sender);
        assert.equal(notices.length, 1);
        assert.include(notices[0]!.text, relation);
        assert.include(notices[0]!.text, run.id);
      }
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect.each(["cancelled", "done"] as const)(
  "keeps a wait for the thread's result open until its pending retry is %s",
  (ending) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const harness = yield* makeHarness(`wait-retry-${ending}`);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const threadId = ThreadId.make(`thread:wait-retry-${ending}`);
        yield* createThread(orchestrator, threadId, harness.cwd, "create");
        yield* startTurn(
          orchestrator,
          eventSink,
          worker,
          harness.quiescence,
          threadId,
          "Build the feature",
          "start",
        );
        const { run } = yield* currentTurn(orchestrator, harness.turns, threadId);
        const wait = yield* threads
          .waitForThread({
            projectId: ProjectId.make(`project:${threadId}`),
            threadId,
            runId: run.id,
            timeoutMs: 24 * 60 * 60 * 1000,
            untilDelegatedWorkSettled: true,
          })
          .pipe(Effect.forkScoped);
        yield* settle(worker, eventSink, harness.quiescence);
        yield* failCurrentTurn(
          orchestrator,
          worker,
          eventSink,
          harness.quiescence,
          harness.turns,
          threadId,
          retryableFailure,
        );
        assert.isUndefined(wait.pollUnsafe());
        if (ending === "cancelled") {
          yield* orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("wait-cancel-retry"),
            threadId,
            cancelAutoRetryOfRunId: run.id,
          });
        } else {
          const pending = (yield* orchestrator.getThreadProjection(threadId)).thread.autoRetry;
          const running = yield* waitForTurnRunning(orchestrator, eventSink, threadId);
          yield* TestClock.adjust(
            `${Date.parse(pending!.retryAt) - (yield* Clock.currentTimeMillis)} millis`,
          );
          yield* runSweep(harness.sweeps, worker);
          yield* Fiber.join(running);
          yield* settle(worker, eventSink, harness.quiescence);
          assert.isUndefined(wait.pollUnsafe());
          yield* completeCurrentTurn(
            orchestrator,
            worker,
            eventSink,
            harness.quiescence,
            harness.turns,
            threadId,
          );
        }
        const result = yield* Fiber.join(wait);
        assert.isFalse(result.timedOut);
        assert.equal(result.resultRun?.status, ending === "cancelled" ? "failed" : "completed");
      }).pipe(Effect.provide(harness.layer));
    }),
);
