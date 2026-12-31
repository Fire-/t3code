import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { BootServices, BootWork, Step } from "../../testkit/story/Step.ts";
import { Provider, Story, type Steps, Thread } from "../../testkit/story/Story.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as StartupWakes from "./StartupWakes.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const WAKE = /The T3 server started at/;
const WakesFile = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Any));
const decodeWakesFile = Schema.decodeEffect(WakesFile);
const encodeWakesFile = Schema.encodeEffect(WakesFile);

const makeStateDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "t3-startup-wakes-" });
});

const wakesFile = Effect.fn(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(stateDir, "startup-wakes.json");
  return {
    write: (contents: string) => fs.writeFileString(filePath, contents),
    read: fs.readFileString(filePath).pipe(Effect.flatMap(decodeWakesFile)),
  };
});

/** What a server start does with the file, over the services of the story's server. */
const deliverSaved = Effect.fn(function* (stateDir: string) {
  yield* StartupWakes.deliverAll({
    stateDir,
    startedAt: yield* DateTime.now,
    wakes: yield* StartupWakes.list(stateDir),
  });
});

/** Recovery names its command after the time, so a restart needs a later one than the last. */
const restart = (bootWork: BootWork): ReadonlyArray<Step> => [
  Story.advance("1 second"),
  Story.reconcile("startup", { abortInFlightCalls: true, boot: bootWork }),
];

const boot = (
  stateDir: string,
  before: Effect.Effect<unknown, Orchestrator.OrchestratorV2Error, BootServices> = Effect.void,
) =>
  restart({
    run: before.pipe(
      Effect.andThen(deliverSaved(stateDir)),
      Effect.provide(NodeServices.layer),
      Effect.orDie,
    ),
  });

/** Swaps in a server whose continuation wait reports itself, then behaves as `wait` says. */
const bootWaiting = Effect.fn(function* (
  stateDir: string,
  wait: (real: Effect.Effect<void>) => Effect.Effect<void>,
) {
  const waiting = yield* Deferred.make<void>();
  return restart({
    parked: Deferred.await(waiting),
    run: Effect.gen(function* () {
      const real = yield* Orchestrator.OrchestratorV2;
      yield* deliverSaved(stateDir).pipe(
        Effect.provideService(
          Orchestrator.OrchestratorV2,
          Orchestrator.OrchestratorV2.of({
            ...real,
            awaitRestartContinuation: (run) =>
              Deferred.succeed(waiting, undefined).pipe(
                Effect.andThen(wait(real.awaitRestartContinuation(run))),
              ),
          }),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.orDie),
  });
});

/** Archiving or deleting a thread unloads it from its provider. */
const unloads = (threadId: ThreadId): ReadonlyArray<Step> => [
  Story.call(Provider.unloadThread, { threadId }),
  Story.succeed(Provider.unloadThread),
];

const wakeMessages = (projection: OrchestrationV2ThreadProjection) =>
  projection.messages.filter((message) => message.id.startsWith("message:startup-wake:"));

const wakeCount = (threadId: ThreadId, count: number) =>
  Story.projection(threadId, (projection) => {
    assert.equal(wakeMessages(projection).length, count);
  });

const idleThread = (threadId: ThreadId): ReadonlyArray<Steps> => [
  Story.runningTurn(threadId, "deploy"),
  Story.emit(Provider.turnCompleted(threadId)),
];

describe("StartupWakes store", () => {
  it.effect("arms, reports, replaces and cancels one wake per thread", () =>
    Effect.gen(function* () {
      const stateDir = yield* makeStateDir;
      const t1 = Thread.ref("store-arm");
      assert.isUndefined(yield* StartupWakes.status(stateDir, t1));

      const first = yield* StartupWakes.arm(stateDir, t1, "first");
      const second = yield* StartupWakes.arm(stateDir, t1, undefined);
      assert.notEqual(second.id, first.id);
      const saved = yield* StartupWakes.list(stateDir);
      assert.equal(saved.length, 1);
      assert.equal(saved[0]?.wake.id, second.id);
      assert.equal(saved[0]?.wake.attempt, 0);
      assert.isUndefined(saved[0]?.wake.note);

      yield* StartupWakes.cancel(stateDir, t1);
      assert.isUndefined(yield* StartupWakes.status(stateDir, t1));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps every thread's wake when they arm at once", () =>
    Effect.gen(function* () {
      const stateDir = yield* makeStateDir;
      const threads = ["a", "b", "c", "d"].map((name) => Thread.ref(`store-${name}`));
      yield* Effect.forEach(threads, (id) => StartupWakes.arm(stateDir, id, id), {
        concurrency: "unbounded",
      });
      const saved = yield* StartupWakes.list(stateDir);
      assert.sameMembers(
        saved.map(({ threadId }) => threadId),
        threads,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("skips and keeps a bad entry, and moves a corrupt file aside on the next arm", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const stateDir = yield* makeStateDir;
      const file = yield* wakesFile(stateDir);
      const t1 = Thread.ref("store-good");
      yield* file.write('{ "thread:bad": { "attempt": "x" } }');
      yield* StartupWakes.arm(stateDir, t1, "good");
      assert.deepEqual(
        (yield* StartupWakes.list(stateDir)).map(({ threadId }) => threadId),
        [t1],
      );
      assert.deepEqual((yield* file.read)["thread:bad"], { attempt: "x" });

      yield* file.write("{ not json");
      assert.deepEqual(yield* StartupWakes.list(stateDir), []);
      yield* StartupWakes.arm(stateDir, t1, "again");
      assert.equal((yield* StartupWakes.status(stateDir, t1))?.note, "again");
      const names = yield* fs.readDirectory(stateDir);
      assert.isTrue(names.some((name) => name.startsWith("startup-wakes.json.corrupt-")));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a removal for an older wake leaves a newer one alone", () =>
    Effect.gen(function* () {
      const stateDir = yield* makeStateDir;
      const t1 = Thread.ref("store-stale-remove");
      const old = yield* StartupWakes.arm(stateDir, t1, "old");
      yield* StartupWakes.arm(stateDir, t1, "new");
      yield* StartupWakes.removeIfUnchanged(stateDir, t1, old.id);
      assert.equal((yield* StartupWakes.status(stateDir, t1))?.note, "new");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("StartupWakes delivery", () => {
  const story = Story.make({ name: "startup-wakes", continueThreadsAfterServerUpdate: false });
  const continuingStory = Story.make({
    name: "startup-wakes-continuing",
    continueThreadsAfterServerUpdate: true,
  });

  it.effect("wakes an idle thread once, with its note, and clears the wake at the next start", () =>
    Effect.gen(function* () {
      const stateDir = yield* makeStateDir;
      const t1 = Thread.ref("wake-idle");
      yield* StartupWakes.arm(stateDir, t1, "replaced");
      yield* StartupWakes.arm(stateDir, t1, "check the build");
      yield* story(
        ...idleThread(t1),
        boot(stateDir),
        Story.turnStarts(t1, WAKE),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (projection) => {
          const [message, ...rest] = wakeMessages(projection);
          assert.equal(rest.length, 0);
          assert.include(message?.text, "Your note: check the build");
          assert.equal(message?.notification?.source.kind, "system");
        }),
        boot(stateDir),
        Story.runs(t1, ["completed", "completed"]),
        wakeCount(t1, 1),
      );
      assert.deepEqual(yield* StartupWakes.list(stateDir), []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("sends the same message after a crash between saving the attempt and sending it", () =>
    Effect.gen(function* () {
      const stateDir = yield* makeStateDir;
      const t1 = Thread.ref("wake-crash-before-send");
      const wake = yield* StartupWakes.arm(stateDir, t1, undefined);
      const file = yield* wakesFile(stateDir);
      const saved = yield* file.read;
      yield* file.write(yield* encodeWakesFile({ [t1]: { ...saved[t1], attempt: 1 } }));
      yield* story(
        ...idleThread(t1),
        boot(stateDir),
        Story.turnStarts(t1, WAKE),
        Story.projection(t1, (projection) => {
          assert.deepEqual(
            wakeMessages(projection).map(({ id }) => id),
            [`message:startup-wake:${wake.id}:1`],
          );
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("sends again when a second restart lands before the wake's turn starts", () =>
    Effect.gen(function* () {
      const stateDir = yield* makeStateDir;
      const t1 = Thread.ref("wake-two-restarts");
      yield* StartupWakes.arm(stateDir, t1, undefined);
      yield* story(
        ...idleThread(t1),
        boot(stateDir),
        Story.call(Provider.startTurn, { threadId: t1, text: WAKE }),
        boot(stateDir),
        Story.turnStarts(t1, WAKE),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "cancelled", "completed"]),
        boot(stateDir),
        wakeCount(t1, 2),
      );
      assert.deepEqual(yield* StartupWakes.list(stateDir), []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("replaces a wake that a second restart left held behind another turn", () =>
    Effect.gen(function* () {
      const stateDir = yield* makeStateDir;
      const t1 = Thread.ref("wake-held");
      yield* StartupWakes.arm(stateDir, t1, undefined);
      const first = yield* bootWaiting(stateDir, (real) => real);
      const second = yield* bootWaiting(stateDir, (real) => real);
      yield* continuingStory(
        Story.runningTurn(t1, "long work"),
        first,
        Story.bootFinishes(),
        Story.turnStarts(t1, /Continue where you left off/),
        Story.runs(t1, ["cancelled", "running", "queued"]),

        second,
        Story.bootFinishes(),
        Story.turnStarts(t1, /Continue where you left off/),
        Story.runs(t1, ["cancelled", "cancelled", "cancelled:held", "running", "queued"]),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, WAKE),
        wakeCount(t1, 2),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("gives up after five attempts that never started", () =>
    Effect.gen(function* () {
      const stateDir = yield* makeStateDir;
      const t1 = Thread.ref("wake-give-up");
      yield* StartupWakes.arm(stateDir, t1, undefined);
      yield* story(
        ...idleThread(t1),
        ...Array.from({ length: 5 }, () => [
          boot(stateDir),
          Story.call(Provider.startTurn, { threadId: t1, text: WAKE }),
        ]).flat(),
        boot(stateDir),
        wakeCount(t1, 5),
        Story.runs(t1, ["completed", ...Array.from({ length: 5 }, () => "cancelled" as const)]),
      );
      assert.deepEqual(yield* StartupWakes.list(stateDir), []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("waits for the interrupted turn to resume, so neither is skipped", () =>
    Effect.gen(function* () {
      const stateDir = yield* makeStateDir;
      const t1 = Thread.ref("wake-after-continuation");
      yield* StartupWakes.arm(stateDir, t1, undefined);
      yield* continuingStory(
        Story.runningTurn(t1, "long work"),
        yield* bootWaiting(stateDir, (real) => real),
        Story.bootFinishes(),
        Story.turnStarts(t1, /Continue where you left off/),
        Story.runs(t1, ["cancelled", "running", "queued"]),
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, WAKE),
        Story.runs(t1, ["cancelled", "completed", "running"]),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("sends anyway when the interrupted turn takes over two minutes to resume", () =>
    Effect.gen(function* () {
      const stateDir = yield* makeStateDir;
      const t1 = Thread.ref("wake-continuation-stuck");
      yield* StartupWakes.arm(stateDir, t1, undefined);
      yield* story(
        ...idleThread(t1),
        yield* bootWaiting(stateDir, () => Effect.never),
        wakeCount(t1, 0),
        Story.advance("2 minutes"),
        Story.bootFinishes(),
        Story.turnStarts(t1, WAKE),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("drops the wake of a thread archived or deleted before the restart", () =>
    Effect.gen(function* () {
      const stateDir = yield* makeStateDir;
      const archived = Thread.ref("wake-archived");
      const deleted = Thread.ref("wake-deleted");
      const missing = Thread.ref("wake-missing");
      for (const id of [archived, deleted, missing]) {
        yield* StartupWakes.arm(stateDir, id, undefined);
      }
      yield* story(
        ...idleThread(archived),
        Story.when(Thread.archive(archived)),
        unloads(archived),
        ...idleThread(deleted),
        Story.when(Thread.delete(deleted)),
        unloads(deleted),
        boot(stateDir),
        Story.runs(archived, ["completed"]),
        wakeCount(archived, 0),
      );
      assert.deepEqual(yield* StartupWakes.list(stateDir), []);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("drops the wake of a thread that moved away and keeps one still moving", () =>
    Effect.gen(function* () {
      const stateDir = yield* makeStateDir;
      const departed = Thread.ref("wake-departed");
      const departing = Thread.ref("wake-departing");
      yield* StartupWakes.arm(stateDir, departed, undefined);
      yield* StartupWakes.arm(stateDir, departing, undefined);
      const move = Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const target = {
          handoffId: "move",
          environmentId: EnvironmentId.make("box"),
          label: "Box",
        };
        yield* orchestrator.dispatch({
          type: "thread.handoff.update",
          commandId: CommandId.make("wake-departed"),
          threadId: departed,
          expected: null,
          handoff: { ...target, state: "departed", threadId: departed },
        });
        yield* orchestrator.dispatch({
          type: "thread.handoff.update",
          commandId: CommandId.make("wake-departing"),
          threadId: departing,
          expected: null,
          handoff: { ...target, state: "departing", projectId: ProjectId.make("project:box") },
        });
      });
      yield* story(
        ...idleThread(departed),
        ...idleThread(departing),
        boot(stateDir, move),
        wakeCount(departed, 0),
        wakeCount(departing, 0),
      );
      assert.deepEqual(
        (yield* StartupWakes.list(stateDir)).map(({ threadId }) => threadId),
        [departing],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("wakes a snoozed thread and leaves the snooze in place", () =>
    Effect.gen(function* () {
      const stateDir = yield* makeStateDir;
      const t1 = Thread.ref("wake-snoozed");
      yield* StartupWakes.arm(stateDir, t1, undefined);
      const snooze = Orchestrator.OrchestratorV2.use((orchestrator) =>
        orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make("wake-snooze"),
          threadId: t1,
          snoozedUntil: "2099-01-01T00:00:00.000Z",
        }),
      );
      yield* story(
        ...idleThread(t1),
        boot(stateDir, snooze),
        Story.turnStarts(t1, WAKE),
        Story.projection(t1, ({ thread }) => assert.isNotNull(thread.snoozedUntil ?? null)),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("starts past a user message the restart put on hold, which stays held", () =>
    Effect.gen(function* () {
      const stateDir = yield* makeStateDir;
      const t1 = Thread.ref("wake-user-held");
      yield* StartupWakes.arm(stateDir, t1, undefined);
      yield* story(
        Story.runningTurn(t1, "long work"),
        Story.when(Thread.queue(t1, "user follow-up")),
        boot(stateDir),
        Story.turnStarts(t1, WAKE),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["cancelled", "queued:held", "completed"]),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the wake for the next start while the thread's provider is disabled", () =>
    Effect.gen(function* () {
      const stateDir = yield* makeStateDir;
      const t1 = Thread.ref("wake-provider-disabled");
      yield* StartupWakes.arm(stateDir, t1, undefined);
      const run = Effect.gen(function* () {
        const real = yield* ThreadManagementService.ThreadManagementService;
        yield* deliverSaved(stateDir).pipe(
          Effect.provideService(
            ThreadManagementService.ThreadManagementService,
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              dispatch: () =>
                Effect.fail(
                  new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                    projectId: ProjectId.make("project:startup-wakes"),
                    instanceId: ProviderInstanceId.make("codex"),
                  }),
                ),
            }),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.orDie);
      yield* story(
        ...idleThread(t1),
        restart({ run }),
        wakeCount(t1, 0),
        boot(stateDir),
        Story.turnStarts(t1, WAKE),
        wakeCount(t1, 1),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("moves to a new message id when the saved one was already rejected", () =>
    Effect.gen(function* () {
      const stateDir = yield* makeStateDir;
      const t1 = Thread.ref("wake-rejected");
      const rejected = yield* Deferred.make<void>();
      const wake = yield* StartupWakes.arm(stateDir, t1, undefined);
      const run = Effect.gen(function* () {
        const real = yield* ThreadManagementService.ThreadManagementService;
        // Refused while archived, so the server records a rejection for the first attempt's id.
        const refused = yield* real
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:startup-wake:${wake.id}:1`),
            threadId: t1,
            messageId: MessageId.make(`message:startup-wake:${wake.id}:1`),
            text: "refused",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "OrchestratorDispatchError");
        yield* real.dispatch({
          type: "thread.unarchive",
          commandId: CommandId.make("wake-unarchive"),
          threadId: t1,
        });
        yield* deliverSaved(stateDir).pipe(
          Effect.provideService(
            ThreadManagementService.ThreadManagementService,
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              dispatch: (command) =>
                real
                  .dispatch(command)
                  .pipe(Effect.tapError(() => Deferred.succeed(rejected, undefined))),
            }),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.orDie);
      yield* story(
        ...idleThread(t1),
        Story.when(Thread.archive(t1)),
        unloads(t1),
        restart({ run, parked: Deferred.await(rejected) }),
        Story.advance("1 second"),
        Story.bootFinishes(),
        Story.turnStarts(t1, WAKE),
        Story.projection(t1, (projection) => {
          assert.deepEqual(
            wakeMessages(projection).map(({ id }) => id),
            [`message:startup-wake:${wake.id}:2`],
          );
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("sends nothing for a wake armed again after the start read the file", () =>
    Effect.gen(function* () {
      const stateDir = yield* makeStateDir;
      const t1 = Thread.ref("wake-rearmed");
      yield* StartupWakes.arm(stateDir, t1, "old");
      const wakes = yield* StartupWakes.list(stateDir);
      yield* StartupWakes.arm(stateDir, t1, "new");
      yield* story(
        ...idleThread(t1),
        restart({
          run: DateTime.now.pipe(
            Effect.flatMap((startedAt) => StartupWakes.deliverAll({ stateDir, startedAt, wakes })),
            Effect.provide(NodeServices.layer),
          ),
        }),
        wakeCount(t1, 0),
      );
      const wake = yield* StartupWakes.status(stateDir, t1);
      assert.equal(wake?.note, "new");
      assert.equal(wake?.attempt, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
