import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { providerAutoRetryContinuationCommand } from "./providerAutoRetry.ts";
import { runProviderAutoRetryMigrations } from "./ProviderAutoRetryMigrations.ts";

const affectsAutoRetry = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated";

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      affectsAutoRetry(event) ? due.invalidate : Effect.void,
    ),
  );
  return Effect.fn("ProviderAutoRetryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const candidates = yield* projections.getAutoRetryCandidates({ now });
    let acted = false;
    for (const thread of candidates) {
      const command = providerAutoRetryContinuationCommand({
        threadId: thread.id,
        autoRetry: thread.autoRetry,
      });
      if (command === null) continue;
      acted = true;
      yield* threads.dispatch(command).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.provider-auto-retry.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    if (acted) return;
    const wakeAt = yield* projections.getAutoRetryWakeAt(now);
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

/** Depends on the migrated T3 database. A failed migration stops automatic retries, never the server. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const migrated = yield* runProviderAutoRetryMigrations.pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logError("Automatic retries are off: their database migration failed.", cause).pipe(
          Effect.as(false),
        ),
      ),
    );
    if (!migrated) return;
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("provider-auto-retry", sweep());
  }),
);
