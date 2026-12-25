import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EventId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type AgentMemoryMode } from "@t3tools/contracts/settings";
import type { MemorySummaryGenerationInput } from "@t3tools/provider-core/server/textGeneration";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as MemorySnapshots from "./MemorySnapshots.ts";
import * as MemoryStore from "./MemoryStore.ts";
import * as MemoryTimeline from "./MemoryTimeline.ts";
import * as MemoryTimelineWorker from "./MemoryTimelineWorker.ts";

const project = ProjectId.make("project");
const main = ThreadId.make("main");
const codex = ProviderInstanceId.make("codex");

const seedProject = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO projection_projects ${sql.insert({
      project_id: project,
      title: "Project",
      workspace_root: "/tmp/project",
      scripts_json: "[]",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    })}`;
  }),
);

const layer = MemorySnapshots.layer.pipe(
  Layer.provideMerge(MemoryTimeline.layer),
  Layer.provideMerge(MemoryStore.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      ProjectStore.layer,
      ServerSettings.layerTest(),
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
      NodeServices.layer,
    ),
  ),
  Layer.provideMerge(seedProject),
  Layer.provideMerge(Sqlite.layerMemory),
);

type Reply = (
  input: MemorySummaryGenerationInput,
) => Effect.Effect<{ readonly summary: string }, TextGenerationError>;

const failure = new TextGenerationError({
  operation: "generateMemorySummary",
  detail: "The model is not running.",
});

const setMode = (agentMemory: AgentMemoryMode) =>
  ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((settings) =>
      settings.updateSettings({ projectSettingsOverrides: { [project]: { agentMemory } } }),
    ),
  );

/** A worker over the test database, and what happens in T3 told to it as events. */
const setup = Effect.fnUntraced(function* (
  reply: Reply = ({ kind, content }) =>
    Effect.succeed({
      summary:
        kind === "merge" ? content.replace("\n", " + ") : content.match(/Task \d+/g)!.join(", "),
    }),
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const timeline = yield* MemoryTimeline.MemoryTimeline;
  const calls: Array<MemorySummaryGenerationInput> = [];
  const model = { reply };
  const makeWorker = MemoryTimelineWorker.make.pipe(
    Effect.provideService(TextGeneration.TextGeneration, {
      ...fromRunner("unused", () => Effect.die("only summaries are expected")),
      generateMemorySummary: (input) =>
        Effect.suspend(() => {
          calls.push(input);
          return model.reply(input);
        }),
    }),
  );
  const worker = yield* makeWorker;
  let events = 0;
  const tell: { to: (event: OrchestrationV2DomainEvent) => Effect.Effect<unknown> } = {
    to: (event) => worker.observe(event).pipe(Effect.orDie),
  };
  const apply = Effect.fnUntraced(function* (event: object) {
    const applied = {
      id: EventId.make(`event:${++events}`),
      occurredAt: yield* DateTime.now,
      ...event,
    } as OrchestrationV2DomainEvent;
    yield* projections.apply(applied);
    yield* tell.to(applied);
  });
  const thread = Effect.fnUntraced(function* (
    threadId: ThreadId,
    overrides: Partial<OrchestrationV2AppThread> = {},
    type: "thread.created" | "thread.settled" | "thread.deleted" = "thread.created",
  ) {
    yield* apply({
      type,
      threadId,
      payload: {
        ...idleThreadProjection({ ...liveThreadShell(threadId), projectId: project }).thread,
        title: `Title of ${threadId}`,
        ...overrides,
      },
    });
  });
  const setRun = Effect.fnUntraced(function* (
    ordinal: number,
    status: OrchestrationV2RunStatus,
    threadId = main,
    type: "run.created" | "run.updated" = "run.updated",
  ) {
    const now = yield* DateTime.now;
    const ended = ["completed", "failed", "interrupted", "rolled_back"].includes(status);
    const runId = RunId.make(`${threadId}:${ordinal}`);
    yield* apply({
      type,
      threadId,
      runId,
      payload: {
        id: runId,
        threadId,
        ordinal,
        providerInstanceId: codex,
        modelSelection: { instanceId: codex, model: "gpt-5" },
        providerThreadId: null,
        userMessageId: MessageId.make(`${runId}:user`),
        rootNodeId: null,
        activeAttemptId: null,
        status,
        requestedAt: now,
        startedAt: now,
        completedAt: ended ? now : null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
  });
  const startRun = Effect.fnUntraced(function* (ordinal: number, threadId = main) {
    yield* TestClock.adjust("1 second");
    yield* setRun(ordinal, "running", threadId, "run.created");
    const now = yield* DateTime.now;
    const runId = RunId.make(`${threadId}:${ordinal}`);
    yield* apply({
      type: "message.updated",
      threadId,
      runId,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: MessageId.make(`${runId}:user`),
        threadId,
        runId,
        nodeId: null,
        role: "user",
        text: `Task ${ordinal}`,
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
      },
    });
  });
  const runs = Effect.fnUntraced(function* (from: number, through = from, threadId = main) {
    for (let ordinal = from; ordinal <= through; ordinal++) {
      yield* startRun(ordinal, threadId);
      yield* setRun(ordinal, "completed", threadId);
    }
  });
  /** Every leaf so far, oldest first. */
  const leaves = Effect.gen(function* () {
    yield* worker.work();
    const { nodes } = yield* timeline.nearby(project);
    return nodes.filter(({ span }) => span === 1).map(({ text, state }) => text ?? state);
  });
  yield* thread(main);
  return { calls, model, worker, makeWorker, tell, thread, setRun, startRun, runs, leaves };
});

describe("MemoryTimelineWorker", () => {
  it.effect("writes a first entry 10 quiet minutes after the last run", () =>
    Effect.gen(function* () {
      const { runs, startRun, setRun, leaves, calls } = yield* setup();
      yield* runs(1);
      yield* TestClock.adjust("9 minutes");
      assert.deepStrictEqual(yield* leaves, []);
      // A new run starts the wait over, and a busy thread is left alone however long it takes.
      yield* startRun(2);
      yield* TestClock.adjust("3 hours");
      assert.deepStrictEqual(yield* leaves, []);
      yield* setRun(2, "completed");
      yield* TestClock.adjust("9 minutes");
      assert.deepStrictEqual(yield* leaves, []);
      yield* TestClock.adjust("1 minute");
      assert.deepStrictEqual(yield* leaves, ["Task 1, Task 2"]);
      assert.deepInclude(calls[0], { kind: "thread", cwd: "/tmp/project", projectId: project });
      yield* TestClock.adjust("30 days");
      assert.strictEqual((yield* leaves).length, 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("waits a day for a few new runs and 10 minutes for five", () =>
    Effect.gen(function* () {
      const { runs, leaves } = yield* setup();
      yield* runs(1);
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual((yield* leaves).length, 1);
      yield* runs(2, 5);
      yield* TestClock.adjust("23 hours");
      assert.strictEqual((yield* leaves).length, 1);
      yield* TestClock.adjust("1 hour");
      assert.strictEqual((yield* leaves).at(-1), "Task 2, Task 3, Task 4, Task 5");
      yield* runs(6, 10);
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual((yield* leaves).length, 3);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("writes at once when the thread is settled", () =>
    Effect.gen(function* () {
      const { runs, thread, leaves } = yield* setup();
      yield* runs(1);
      const settledAt = yield* DateTime.now;
      yield* thread(main, { settledOverride: "settled", settledAt }, "thread.settled");
      assert.deepStrictEqual(yield* leaves, ["Task 1"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("sums up 20 runs at a time, even while the thread is busy", () =>
    Effect.gen(function* () {
      const { runs, startRun, setRun, leaves } = yield* setup();
      yield* runs(1, 19);
      yield* startRun(20);
      assert.deepStrictEqual(yield* leaves, []);
      yield* setRun(20, "completed");
      yield* startRun(21);
      const [first, ...rest] = yield* leaves;
      assert.match(first!, /^Task 1, .*Task 20$/);
      assert.deepStrictEqual(rest, []);
      yield* setRun(21, "completed");
      yield* TestClock.adjust("24 hours");
      assert.deepStrictEqual((yield* leaves).slice(1), ["Task 21"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("leaves out rolled back runs, and makes no entry when nothing is left", () =>
    Effect.gen(function* () {
      const { runs, setRun, leaves, calls } = yield* setup();
      yield* runs(1);
      yield* setRun(1, "rolled_back");
      yield* TestClock.adjust("2 days");
      assert.deepStrictEqual(yield* leaves, []);
      assert.strictEqual(calls.length, 0);
      yield* runs(2, 3);
      yield* setRun(3, "rolled_back");
      yield* TestClock.adjust("10 minutes");
      assert.deepStrictEqual(yield* leaves, ["Task 2"]);
      // Rewinding past an entry later does not change it.
      yield* setRun(2, "rolled_back");
      yield* runs(4);
      yield* TestClock.adjust("24 hours");
      assert.deepStrictEqual(yield* leaves, ["Task 2", "Task 4"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("starts with the first run after memory is on, and never catches up on the rest", () =>
    Effect.gen(function* () {
      const { runs, startRun, setRun, leaves, worker } = yield* setup();
      const settings = yield* ServerSettings.ServerSettingsService;
      const switchTo = Effect.fnUntraced(function* (mode: AgentMemoryMode) {
        const before = yield* settings.getSettings;
        yield* worker.applySettings(before, yield* setMode(mode));
      });
      yield* switchTo("facts");
      yield* runs(1, 3);
      yield* startRun(4);
      yield* switchTo("full");
      yield* setRun(4, "completed");
      yield* TestClock.adjust("2 days");
      assert.deepStrictEqual(yield* leaves, []);
      yield* runs(5);
      yield* TestClock.adjust("10 minutes");
      assert.deepStrictEqual(yield* leaves, ["Task 5"]);

      // Followed by now, with one run waiting for its entry when memory goes off.
      yield* runs(6);
      yield* switchTo("off");
      yield* runs(7);
      yield* startRun(8);
      yield* switchTo("full");
      yield* setRun(8, "completed");
      yield* TestClock.adjust("2 days");
      assert.deepStrictEqual(yield* leaves, ["Task 5"]);
      yield* runs(9);
      yield* TestClock.adjust("2 days");
      assert.deepStrictEqual(yield* leaves, ["Task 5", "Task 9"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("never reads threads that are not the user's own", () =>
    Effect.gen(function* () {
      const { thread, runs, leaves, calls } = yield* setup();
      const lineage = { parentThreadId: main, relationshipToParent: null, rootThreadId: main };
      const excluded: Record<string, Partial<OrchestrationV2AppThread>> = {
        subagent: { lineage: { ...lineage, relationshipToParent: "subagent" } },
        side: { lineage: { ...lineage, relationshipToParent: "fork", sideChat: true } },
        step: { lineage: { ...lineage, workflowStep: true } },
        linked: { linkOrigin: { sessionId: "session", label: "Laptop" } },
        delegated: {
          delegatedFrom: { environmentId: "env" as never, threadId: main, title: "Remote" },
        },
        shared: {
          guestShare: {
            id: "share" as never,
            host: "guest.example",
            createdAt: "1970-01-01T00:00:00.000Z",
            expiresAt: "2999-01-01T00:00:00.000Z",
            guestName: null,
            messages: [],
          },
        },
      };
      for (const [name, overrides] of Object.entries(excluded)) {
        yield* thread(ThreadId.make(name), overrides);
        yield* runs(1, 1, ThreadId.make(name));
      }
      const fork = ThreadId.make("fork");
      yield* thread(fork, { lineage: { ...lineage, relationshipToParent: "fork" } });
      yield* runs(7, 7, fork);
      yield* TestClock.adjust("2 days");
      assert.deepStrictEqual(yield* leaves, ["Task 7"]);
      assert.strictEqual(calls.length, 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("neither loses nor repeats an entry across a restart", () =>
    Effect.gen(function* () {
      const { runs, startRun, setRun, leaves, makeWorker, tell, calls } = yield* setup();
      yield* runs(1);
      yield* startRun(2);
      // The server goes down before it handles the end of this run.
      tell.to = () => Effect.void;
      yield* setRun(2, "completed");
      yield* TestClock.adjust("1 day");
      const restarted = yield* makeWorker;
      yield* restarted.recover();
      yield* restarted.work();
      yield* restarted.recover();
      yield* restarted.work();
      assert.deepStrictEqual(yield* leaves, ["Task 1, Task 2"]);
      assert.strictEqual(calls.length, 1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("saves nothing when the thread is deleted or memory goes off during the call", () =>
    Effect.gen(function* () {
      const { runs, thread, leaves, model } = yield* setup();
      const timeline = yield* MemoryTimeline.MemoryTimeline;
      const settings = yield* ServerSettings.ServerSettingsService;
      const second = ThreadId.make("second");
      yield* thread(second);
      yield* runs(1);
      model.reply = () =>
        thread(main, { deletedAt: DateTime.makeUnsafe(0) }, "thread.deleted").pipe(
          Effect.andThen(timeline.forgetDeletedThreads()),
          Effect.orDie,
          Effect.as({ summary: "Too late" }),
        );
      yield* TestClock.adjust("10 minutes");
      assert.deepStrictEqual(yield* leaves, []);

      yield* runs(1, 1, second);
      model.reply = () =>
        setMode("off").pipe(
          Effect.provideService(ServerSettings.ServerSettingsService, settings),
          Effect.orDie,
          Effect.as({ summary: "Too late" }),
        );
      yield* TestClock.adjust("10 minutes");
      assert.deepStrictEqual(yield* leaves, []);
      yield* setMode("full");
      yield* TestClock.adjust("2 days");
      assert.deepStrictEqual(yield* leaves, []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("stops at a deleted thread that cleanup has not reached yet", () =>
    Effect.gen(function* () {
      const { runs, thread, worker, calls } = yield* setup();
      yield* runs(1);
      yield* thread(main, { deletedAt: DateTime.makeUnsafe(0) }, "thread.deleted");
      yield* TestClock.adjust("1 day");
      assert.isNull(yield* worker.work());
      assert.strictEqual(calls.length, 0);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("tries again after 1, 10 and 60 minutes, then uses the thread's title", () =>
    Effect.gen(function* () {
      const { runs, leaves, calls } = yield* setup(() => Effect.fail(failure));
      yield* runs(1);
      yield* TestClock.adjust("10 minutes");
      const triedAfter: Array<number> = [];
      for (let minute = 0; minute <= 80; minute++) {
        const before = calls.length;
        yield* leaves;
        if (calls.length > before) triedAfter.push(minute);
        yield* TestClock.adjust("1 minute");
      }
      assert.deepStrictEqual(triedAfter, [0, 1, 11, 71]);
      assert.deepStrictEqual(yield* leaves, ["Title of main"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("asks once more for a shorter summary, then cuts it", () =>
    Effect.gen(function* () {
      const { runs, leaves, calls } = yield* setup(() =>
        Effect.succeed({ summary: "é".repeat(150) }),
      );
      yield* runs(1);
      yield* TestClock.adjust("10 minutes");
      assert.deepStrictEqual(yield* leaves, [`${"é".repeat(98)}…`]);
      assert.deepStrictEqual(
        calls.map(({ rejectedBytes }) => rejectedBytes),
        [undefined, 300],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("replaces a summary that holds a secret, and a title that does too", () =>
    Effect.gen(function* () {
      const { runs, thread, leaves } = yield* setup(() =>
        Effect.succeed({ summary: "Set password=hunter2 on staging" }),
      );
      const second = ThreadId.make("second");
      yield* thread(second, { title: "Use token=hunter2hunter2" });
      yield* runs(1);
      yield* TestClock.adjust("1 minute");
      yield* runs(1, 1, second);
      yield* TestClock.adjust("10 minutes");
      assert.deepStrictEqual(yield* leaves, ["Title of main", "Summary withheld"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("writes with the memory model when one is picked, and retries on that one", () =>
    Effect.gen(function* () {
      const { runs, leaves, calls, model } = yield* setup();
      const settings = yield* ServerSettings.ServerSettingsService;
      const works = model.reply;
      const { textGenerationModelSelection } = yield* settings.getSettings;
      yield* runs(1);
      yield* TestClock.adjust("10 minutes");
      yield* leaves;
      const memoryModel = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "picked" };
      yield* settings.updateSettings({
        projectSettingsOverrides: { [project]: { agentMemoryModelSelection: memoryModel } },
      });
      model.reply = () => Effect.fail(failure);
      yield* runs(2, 6);
      yield* TestClock.adjust("10 minutes");
      yield* leaves;
      model.reply = works;
      yield* TestClock.adjust("1 minute");
      assert.strictEqual((yield* leaves).length, 2);
      assert.deepStrictEqual(
        calls.filter(({ kind }) => kind === "thread").map(({ modelSelection }) => modelSelection),
        [textGenerationModelSelection, memoryModel, memoryModel],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("waits while the local model is off or gone, and asks no other one", () =>
    Effect.gen(function* () {
      const { runs, leaves, calls, worker } = yield* setup();
      const settings = yield* ServerSettings.ServerSettingsService;
      const local = { instanceId: ProviderInstanceId.make("local-model"), model: "qwen" };
      const generator = {
        kind: "openaiCompatible",
        baseUrl: "http://127.0.0.1:8080/v1",
        apiKey: "",
        enabled: true,
      } as const;
      const setGenerator = (value: Partial<typeof generator> | null) =>
        settings.updateSettings({ textGenerators: { [local.instanceId]: value } } as never);
      yield* setGenerator(generator);
      yield* settings.updateSettings({ textGenerationModelSelection: local });
      yield* setGenerator({ ...generator, enabled: false } as never);
      yield* runs(1);
      yield* TestClock.adjust("2 days");
      assert.deepStrictEqual(yield* leaves, []);
      yield* setGenerator(null);
      yield* TestClock.adjust("2 days");
      assert.deepStrictEqual(yield* leaves, []);
      assert.deepStrictEqual(calls, []);

      // Nothing was given up meanwhile, and the settings change alone starts the work.
      yield* worker.start(Stream.never);
      yield* TestClock.adjust("1 second");
      yield* setGenerator(generator);
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(
        calls.map(({ modelSelection }) => modelSelection),
        [local],
      );
      assert.deepStrictEqual(yield* leaves, ["Task 1"]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("writes an entry for a thread that was deleted and imported again", () =>
    Effect.gen(function* () {
      const { runs, thread, leaves, calls } = yield* setup();
      const sql = yield* SqlClient.SqlClient;
      const timeline = yield* MemoryTimeline.MemoryTimeline;
      yield* runs(1);
      yield* TestClock.adjust("10 minutes");
      yield* leaves;
      yield* thread(main, { deletedAt: yield* DateTime.now }, "thread.deleted");
      yield* timeline.forgetDeletedThreads();
      // The purge that follows a deletion.
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE thread_id = ${main}`;
      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE thread_id = ${main}`;
      yield* thread(main, { deletedAt: null, historyOrigin: "v1_import" });
      yield* runs(1);
      yield* TestClock.adjust("10 minutes");
      assert.deepStrictEqual(yield* leaves, ["deleted", "Task 1"]);
      assert.strictEqual(calls.length, 2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("gives up on an entry it cannot save, and gets on with the rest meanwhile", () =>
    Effect.gen(function* () {
      const { runs, thread, leaves, calls, worker } = yield* setup();
      const sql = yield* SqlClient.SqlClient;
      const timeline = yield* MemoryTimeline.MemoryTimeline;
      const [second, third] = [ThreadId.make("second"), ThreadId.make("third")];
      yield* thread(second);
      yield* thread(third);
      yield* sql`
        CREATE TRIGGER broken_leaf BEFORE INSERT ON memory_node WHEN NEW.thread_id = 'main'
        BEGIN SELECT RAISE(ABORT, 'broken'); END
      `;
      yield* sql`
        CREATE TRIGGER broken_merge BEFORE UPDATE OF text ON memory_node WHEN NEW.span = 2
        BEGIN SELECT RAISE(ABORT, 'broken'); END
      `;
      yield* runs(1);
      yield* runs(2, 2, second);
      yield* runs(3, 3, third);
      yield* worker.start(Stream.never);
      yield* TestClock.adjust("10 minutes");
      assert.deepStrictEqual(yield* leaves, ["Task 2", "Task 3"]);
      for (let minute = 0; minute < 24 * 60; minute += 10) yield* TestClock.adjust("10 minutes");
      const asked = (kind: string, text: string) =>
        calls.filter((call) => call.kind === kind && call.content.includes(text)).length;
      assert.strictEqual(asked("thread", "Task 1"), 4);
      assert.strictEqual(asked("merge", "Task 2"), 4);
      const { dueAt, coveredThrough } = (yield* timeline.thread(main))!;
      assert.deepStrictEqual({ dueAt, coveredThrough }, { dueAt: null, coveredThrough: 1 });

      yield* sql`DROP TRIGGER broken_leaf`;
      yield* runs(2);
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual((yield* leaves).at(-1), "Task 2");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("keeps the running turn when a message queued behind it is cancelled", () =>
    Effect.gen(function* () {
      const { startRun, setRun, leaves } = yield* setup();
      yield* startRun(1);
      yield* setRun(2, "queued", main, "run.created");
      yield* setRun(2, "cancelled");
      yield* setRun(1, "completed");
      yield* TestClock.adjust("10 minutes");
      assert.deepStrictEqual(yield* leaves, ["Task 1"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("finds a secret that the length limit would cut", () =>
    Effect.gen(function* () {
      const long = `${"x".repeat(176)} key ghp_${"A1b2C3d4E5f6".repeat(3)}`;
      const { runs, thread, leaves } = yield* setup(() => Effect.succeed({ summary: long }));
      const second = ThreadId.make("second");
      yield* thread(second, { title: long });
      yield* runs(1);
      yield* TestClock.adjust("1 minute");
      yield* runs(1, 1, second);
      yield* TestClock.adjust("10 minutes");
      assert.deepStrictEqual(yield* leaves, ["Title of main", "Summary withheld"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("hides e-mail addresses in a summary and in a title before the length limit", () =>
    Effect.gen(function* () {
      const long = `${"x".repeat(190)} jane.doe@example.com`;
      const { runs, thread, leaves } = yield* setup(({ content }) =>
        Effect.succeed({ summary: content.includes("Task 2") ? "password=hunter2" : long }),
      );
      const second = ThreadId.make("second");
      yield* thread(second, { title: "Reply to jane.doe@example.com" });
      yield* runs(1);
      yield* TestClock.adjust("1 minute");
      yield* runs(2, 2, second);
      yield* TestClock.adjust("10 minutes");
      assert.deepStrictEqual(yield* leaves, [`${"x".repeat(190)} [email]`, "Reply to [email]"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps a model's malformed answer out of the traces", () =>
    Effect.gen(function* () {
      const answer = "Moved the billing job";
      const { runs, thread, leaves, model } = yield* setup();
      const second = ThreadId.make("second");
      yield* thread(second);
      yield* runs(1);
      yield* runs(2, 2, second);
      yield* TestClock.adjust("10 minutes");
      const works = model.reply;
      const broken: Reply = () =>
        Effect.fail(
          new TextGenerationError({
            operation: "generateMemorySummary",
            detail: `Droid CLI returned invalid structured output: ${answer}`,
          }),
        );
      const spans: Array<string> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (time, exit) => {
            spans.push(`${span.name} ${Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "ok"}`);
            end(time, exit);
          };
          return span;
        },
      });
      model.reply = broken;
      yield* leaves.pipe(Effect.withTracer(tracer));
      model.reply = (input) => (input.kind === "merge" ? broken(input) : works(input));
      yield* TestClock.adjust("1 minute");
      yield* leaves.pipe(Effect.withTracer(tracer));
      assert.isTrue(spans.some((span) => span.includes("writeMerge")));
      assert.deepStrictEqual(
        spans.filter((span) => span.includes(answer)),
        [],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps retrying a merge daily, and new notes use its two halves meanwhile", () =>
    Effect.gen(function* () {
      const { runs, thread, leaves, calls, model } = yield* setup();
      const works = model.reply;
      model.reply = (input) => (input.kind === "merge" ? Effect.fail(failure) : works(input));
      const second = ThreadId.make("second");
      yield* thread(second);
      yield* runs(1);
      yield* runs(2, 2, second);
      yield* TestClock.adjust("10 minutes");
      yield* leaves;
      const snapshots = yield* MemorySnapshots.MemorySnapshots;
      const note = yield* snapshots.preview(project);
      assert.match(note!, /- N0\+1 \(.*\): Task 1\n- N1\+1 \(.*\): Task 2\n/);
      yield* setMode("facts");
      assert.notInclude(yield* snapshots.preview(project), "Task 1");
      yield* setMode("full");

      for (const wait of ["1 minute", "10 minutes", "1 hour", "1 day", "1 day"] as const) {
        const before = calls.length;
        yield* TestClock.adjust(wait);
        yield* leaves;
        assert.strictEqual(calls.length, before + 1, wait);
      }
      model.reply = works;
      yield* TestClock.adjust("1 day");
      yield* leaves;
      const timeline = yield* MemoryTimeline.MemoryTimeline;
      assert.deepStrictEqual(
        (yield* timeline.top(project)).map(({ text }) => text),
        ["Task 1 + Task 2"],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("runs on its own once started, from an event to a rebuilt parent", () =>
    Effect.gen(function* () {
      const asked = yield* Queue.unbounded<MemorySummaryGenerationInput>();
      const answered = yield* Queue.unbounded<string>();
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const { runs, thread, tell, worker } = yield* setup((input) =>
        Queue.offer(asked, input).pipe(
          Effect.andThen(Queue.take(answered)),
          Effect.map((summary) => ({ summary })),
        ),
      );
      tell.to = (event) => Queue.offer(events, event);
      const seen = yield* Deferred.make<void>();
      yield* worker.start(
        Stream.fromQueue(events).pipe(
          Stream.tap((event) =>
            event.type === "thread.pinned" ? Deferred.succeed(seen, undefined) : Effect.void,
          ),
        ),
      );
      const second = ThreadId.make("second");
      yield* thread(second);
      yield* runs(1);
      yield* runs(2, 2, second);
      // Marks the point where the worker has handled everything above.
      yield* Queue.offer(events, { type: "thread.pinned" } as OrchestrationV2DomainEvent);
      yield* Deferred.await(seen);
      yield* TestClock.adjust("10 minutes");
      for (const summary of ["Did one", "Did two", "Did both"]) {
        yield* Queue.take(asked);
        yield* Queue.offer(answered, summary);
      }
      // Deleting an entry wakes it: the parent is one half now, which needs no model call.
      const timeline = yield* MemoryTimeline.MemoryTimeline;
      yield* timeline.deleteLeaf(project, 0);
      yield* thread(ThreadId.make("third"));
      yield* runs(3, 3, ThreadId.make("third"));
      const { content } = yield* Queue.take(asked).pipe(
        Effect.raceFirst(TestClock.adjust("1 minute").pipe(Effect.forever)),
      );
      assert.include(content, "Task 3");
      assert.deepStrictEqual(
        (yield* timeline.top(project)).map(({ text }) => text),
        ["Did two"],
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
