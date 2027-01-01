import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { WatchedLimitSources } from "@t3tools/shared/agentUsageLimits";
import { Quiescence } from "@t3tools/shared/Quiescence";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as UsageWatchDemand from "../usage/UsageWatchDemand.ts";
import * as UsageWatchService from "../usage/UsageWatchService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  evaluateUsageWatch,
  headroomText,
  usageNoticeLines,
  usageNoticeNotification,
} from "./usageWatch.ts";

const logFailure =
  (message: string, fields: Record<string, unknown>) =>
  <E>(cause: Cause.Cause<E>): Effect.Effect<void> =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.logWarning(message, { ...fields, cause });

/** The thread a lifecycle event carries whole, or undefined for the others. */
const threadOf = (event: OrchestrationV2DomainEvent): OrchestrationV2AppThread | undefined =>
  "payload" in event &&
  typeof event.payload === "object" &&
  event.payload !== null &&
  "modelSelection" in event.payload &&
  "lineage" in event.payload
    ? event.payload
    : undefined;

/** Older servers copied a parent's watch to its subagents. No watch starts before its own thread. */
const inheritedWatch = ({ usageWatch, createdAt, lineage }: OrchestrationV2AppThread) =>
  usageWatch != null &&
  lineage.relationshipToParent === "subagent" &&
  Date.parse(usageWatch.startedAt) < DateTime.toEpochMillis(createdAt);

/** What makes a thread worth evaluating without a new reading: another watch or another model. */
const watchedAs = ({ usageWatch, modelSelection }: OrchestrationV2AppThread) =>
  `${usageWatch?.startedAt} ${modelSelection.instanceId} ${modelSelection.model}`;

/** Tells watching threads about usage limits as T3 Code's own readings change. Reads nothing itself. */
export class UsageWatchReactor extends Context.Service<
  UsageWatchReactor,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("t3/orchestration-v2/UsageWatchReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const sources = yield* UsageLimitSources.UsageLimitSources;
  const usage = yield* UsageWatchService.UsageWatchService;
  const demand = yield* UsageWatchDemand.UsageWatchDemand;
  const random = yield* SecureRandom.SecureRandom;
  const quiescence = yield* Quiescence;
  const watching = new Map<ThreadId, string>();
  const needed = new Map<ThreadId, WatchedLimitSources>();
  // A pass reads a watch and records what it told, so passes must not overlap.
  const passes = Semaphore.makeUnsafe(1);

  const evaluateThread = Effect.fn("UsageWatchReactor.evaluateThread")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* projections.getThread(threadId);
    const watch = thread.usageWatch;
    if (watch == null || thread.archivedAt !== null || thread.deletedAt !== null) {
      watching.delete(threadId);
      needed.delete(threadId);
      return;
    }
    if (thread.handoff?.state === "departed") {
      needed.delete(threadId);
      return;
    }
    if (inheritedWatch(thread)) {
      needed.delete(threadId);
      yield* usage.unwatch(threadId);
      return;
    }
    needed.set(threadId, yield* usage.sources(thread, watch));
    // The move must not lose a notice; whoever holds the thread afterwards sends it.
    if (thread.handoff?.state === "departing") return;
    const report = evaluateUsageWatch(watch, yield* usage.accounts(thread));
    if (report.changes.length === 0 && report.windows.length === watch.windows.length) return;
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const uuid = yield* random.uuidV4();
    // Another account's news is no reason to switch model, and no sign that this one is back.
    const own = report.changes.filter((change) => change.limitsThread);
    const crossed = own.some((change) => change.kind === "crossed");
    const reset = own.some((change) => change.kind === "reset");
    const modelSpent = !reset && (yield* usage.modelSpent(thread));
    const lines = usageNoticeLines(report.changes, now);
    yield* engine.dispatch({
      type: "thread.usage-watch.sync",
      commandId: CommandId.make(`server:usage-watch:${threadId}:${uuid}`),
      threadId,
      startedAt: watch.startedAt,
      windows: report.windows,
      ...(report.changes.length === 0
        ? {}
        : {
            notice: {
              messageId: MessageId.make(`message:usage-watch:${uuid}`),
              lines,
              reset,
              modelSpent,
              ...(crossed
                ? { headroom: headroomText(yield* usage.headroom(thread), watch.thresholds[0]!) }
                : {}),
              notification: usageNoticeNotification(report.changes, lines, modelSpent),
            },
          }),
    });
  });

  const evaluate = (threadIds: Iterable<ThreadId>) =>
    quiescence.busy(
      passes.withPermit(
        Effect.forEach(
          [...threadIds],
          (threadId) =>
            evaluateThread(threadId).pipe(
              Effect.catchCause(logFailure("usage watch check failed", { threadId })),
            ),
          { discard: true },
        ).pipe(Effect.ensuring(Effect.suspend(() => demand.set(needed.values())))),
      ),
    );

  const follow = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    const thread = threadOf(event);
    if (thread === undefined) return;
    if (thread.usageWatch == null || thread.archivedAt !== null || thread.deletedAt !== null) {
      watching.delete(thread.id);
      // Behind any pass that read the watch before it ended.
      yield* passes.withPermit(
        Effect.suspend(() => {
          needed.delete(thread.id);
          return demand.set(needed.values());
        }),
      );
      return;
    }
    const as = watchedAs(thread);
    if (watching.get(thread.id) === as) return;
    watching.set(thread.id, as);
    yield* evaluate([thread.id]);
  });

  const start = Effect.fn("UsageWatchReactor.start")(function* () {
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("lifecycle"), follow).pipe(
        Effect.catchCause(logFailure("usage watch event stream failed", {})),
      ),
    );
    yield* forkParked(
      Effect.gen(function* () {
        for (const threadId of yield* projections.getUsageWatchThreadIds) {
          if (!watching.has(threadId)) watching.set(threadId, "");
        }
        yield* Stream.merge(
          Stream.map(registry.streamChanges, () => undefined),
          Stream.map(sources.streamChanges, () => undefined),
        ).pipe(
          // One pass reads every current value, so readings that land during it need one more.
          Stream.buffer({ capacity: 1, strategy: "sliding" }),
          Stream.runForEach(() => evaluate(watching.keys())),
        );
      }).pipe(Effect.catchCause(logFailure("usage watch readings stream failed", {}))),
    );
  });

  return UsageWatchReactor.of({ start });
});

export const layer = Layer.effect(UsageWatchReactor, make);
