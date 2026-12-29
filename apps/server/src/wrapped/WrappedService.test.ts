import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { buildWrappedReport } from "@t3tools/shared/wrappedReport";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageService from "../usage/UsageService.ts";
import { createOverrideRateTable } from "../usage/usagePricing.ts";
import * as ChildWork from "./ChildWork.ts";
import * as WrappedService from "./WrappedService.ts";

const price = { inputCostPerMillionTokens: 10, outputCostPerMillionTokens: 10 };

const rates = createOverrideRateTable({
  "glm-5.3": price,
  "mistral/zai-glm-5-3": price,
  "claude-opus-5-5": price,
  "crofai/kimi-k3": price,
});
/**
 * Wrapped only reads rates. The real usage layer also needs every provider's transcript reader,
 * and which providers there are differs between builds.
 */
const ratesOnly: Pick<UsageService.UsageService["Service"], "readRates"> = {
  readRates: Effect.succeed(rates),
};
const layerRates = Layer.succeed(
  UsageService.UsageService,
  ratesOnly as UsageService.UsageService["Service"],
);

/* A home of the test's own, so no Droid or Prime session of this machine is read. */
const layerHome = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "wrapped-home-" });
    return Layer.merge(
      Layer.succeed(HostProcess.HomeDirectory, home),
      Layer.succeed(HostProcess.Environment, {}),
    );
  }),
);

const layer = WrappedService.layer.pipe(
  Layer.provideMerge(ChildWork.layer),
  Layer.provideMerge(layerHome),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "wrapped-" })),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provide(
    ServerSettings.layerTest({
      usageModelAliases: { "custom:claude-opus-5-5-hub": "claude-opus-5-5" },
    }),
  ),
  Layer.provide(ProviderRegistry.layerEmpty),
  Layer.provide(layerRates),
  Layer.provideMerge(NodeServices.layer),
);

/** A thread with four prompts and one priced turn on one day of June. */
const addThread = Effect.fn("addThread")(function* (day: number, driver: string, model: string) {
  const sql = yield* SqlClient.SqlClient;
  const threadId = `thread-${day}`;
  const at = (minute: number) => `2026-06-0${day}T12:0${minute}:00.000Z`;
  const selection = JSON.stringify({ modelSelection: { instanceId: driver, model } });
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: threadId,
      project_id: "project",
      title: "Thread",
      default_provider: driver,
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: at(0),
      updated_at: at(0),
      payload_json: selection,
    })}
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_runs ${sql.insert({
      run_id: `run-${day}`,
      thread_id: threadId,
      ordinal: 1,
      provider: driver,
      status: "completed",
      requested_at: at(0),
      payload_json: selection,
    })}
  `;
  for (const minute of [0, 1, 2, 3]) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages ${sql.insert({
        message_id: `message-${day}-${minute}`,
        thread_id: threadId,
        run_id: `run-${day}`,
        role: "user",
        streaming: 0,
        created_at: at(minute),
        updated_at: at(minute),
        payload_json: JSON.stringify({ createdBy: "user", text: "Go" }),
      })}
    `;
  }
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_turns ${sql.insert({
      provider_turn_id: `turn-${day}`,
      thread_id: threadId,
      provider_thread_id: `provider-thread-${day}`,
      node_id: `node-${day}`,
      ordinal: 1,
      status: "completed",
      started_at: at(0),
      completed_at: at(5),
      payload_json: JSON.stringify({
        model,
        turnTokenUsage: { usageStatus: "complete", inputTokens: 1_000_000, outputTokens: 0 },
      }),
    })}
  `;
});

it.effect("keeps one model per name, and says which program ran each prompt", () =>
  Effect.gen(function* () {
    // Droid ran the model first, Prime ran it more.
    yield* addThread(1, "droid", "glm-5.3");
    yield* addThread(2, "prime-agent", "mistral/zai-glm-5-3");
    yield* addThread(3, "prime-agent", "mistral/zai-glm-5-3");
    yield* addThread(4, "prime-agent", "mistral/zai-glm-5-3");
    yield* addThread(5, "droid", "custom:claude-opus-5-5-hub");
    yield* addThread(6, "claudeAgent", "claude-opus-5-5");
    // What an agent sends a thread is not a prompt the user typed.
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages ${sql.insert({
        message_id: "message-from-agent",
        thread_id: "thread-6",
        run_id: "run-6",
        role: "user",
        streaming: 0,
        created_at: "2026-06-06T12:05:00.000Z",
        updated_at: "2026-06-06T12:05:00.000Z",
        payload_json: JSON.stringify({ createdBy: "agent", text: "Go" }),
      })}
    `;

    const wrapped = yield* WrappedService.WrappedService;
    const history = yield* wrapped.read();

    expect(history.programs).toBe(1);
    expect(history.models).toEqual([
      { name: "GLM 5.3", family: "other" },
      { name: "Opus 5.5", family: "claude" },
    ]);
    expect(history.prompts).toHaveLength(24);
    expect(history.prompts.filter((_, index) => index % 4 === 0).map(({ p }) => p)).toEqual([
      "droid",
      "prime-agent",
      "prime-agent",
      "prime-agent",
      "droid",
      "claudeAgent",
    ]);

    const report = buildWrappedReport([history], "UTC");
    expect(report.mainModel?.ranking).toEqual([
      { model: { name: "GLM 5.3", family: "other" }, days: 4 },
      { model: { name: "Opus 5.5", family: "claude" }, days: 2 },
    ]);
    expect(report.families?.map(({ shares }) => shares)).toEqual([
      { droid: 1 },
      { "prime-agent": 1 },
      { "prime-agent": 1 },
      { "prime-agent": 1 },
      { droid: 1 },
      { claudeAgent: 1 },
    ]);
    expect(report.spend?.models).toEqual([
      { model: { name: "GLM 5.3", family: "other" }, usd: 40 },
      { model: { name: "Opus 5.5", family: "claude" }, usd: 20 },
    ]);
  }).pipe(Effect.provide(layer)),
);

const writeSessionFile = Effect.fn("writeSessionFile")(function* (
  parts: ReadonlyArray<string>,
  ...lines: ReadonlyArray<object>
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(yield* HostProcess.HomeDirectory, ...parts);
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(file, lines.map((line) => JSON.stringify(line)).join("\n"));
  return file;
});

const primeHeader = (timestamp: string) => ({ type: "session", id: "header", timestamp });
const primeReply = (timestamp: string, input: number, model = "zai-glm-5-3") => ({
  type: "message",
  timestamp,
  message: { role: "assistant", model, usage: { input, output: 0, cacheRead: 0, cacheWrite: 0 } },
});

const addPrimeChild = Effect.fn("addPrimeChild")(function* (
  parent: string,
  child: string,
  startedAt: string,
  repliedAt: string,
) {
  const folder = [".prime", "agent", "session-artifacts", parent, child];
  yield* writeSessionFile(
    [...folder, "session.jsonl"],
    primeHeader(startedAt),
    primeReply(repliedAt, 500_000, "kimi-k3"),
  );
  yield* writeSessionFile([...folder, "rlm-subagent.json"], {
    model: { provider: "crofai", modelId: "kimi-k3" },
  });
});

const addDroidChild = Effect.fn("addDroidChild")(function* (child: string) {
  yield* writeSessionFile([".factory", "sessions", "-repo", `${child}.settings.json`], {
    model: "claude-opus-5-5",
    inclusiveTokenUsage: { inputTokens: 100, outputTokens: 1 },
  });
});

/** Points thread 2 at one Prime session, as a rollback or a new folder moves it. */
const usePrimeSession = Effect.fn("usePrimeSession")(function* (id: string, startedAt: string) {
  const sql = yield* SqlClient.SqlClient;
  const file = yield* writeSessionFile(
    [".prime", "agent", "sessions", `${id}.jsonl`],
    primeHeader(startedAt),
    primeReply(startedAt, 1),
  );
  yield* sql`DELETE FROM orchestration_v2_projection_provider_threads`;
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_threads ${sql.insert({
      provider_thread_id: "provider-thread-2",
      thread_id: "thread-2",
      provider: "prime-agent",
      driver: "prime-agent",
      status: "idle",
      updated_at: startedAt,
      payload_json: JSON.stringify({ nativeThreadRef: { nativeId: file } }),
    })}
  `;
});

const finished = (driver: string, nativeId: string, threadId: string) =>
  ({
    type: "subagent.updated",
    payload: {
      origin: "provider_native",
      driver,
      threadId,
      runId: null,
      nativeTaskRef: { nativeId },
      model: null,
      completedAt: DateTime.makeUnsafe("2026-06-02T12:04:00.000Z"),
    },
  }) as unknown as OrchestrationV2DomainEvent;

const ledgerFile = Effect.gen(function* () {
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  return path.join(stateDir, "wrapped-child-work.json");
});

const ledgerKeys = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return Object.keys(JSON.parse(yield* fs.readFileString(yield* ledgerFile))).sort();
});

it.effect("keeps each child as it finishes, and no other", () =>
  Effect.gen(function* () {
    yield* usePrimeSession("parent-b", "2026-06-02T12:00:00.000Z");
    yield* addDroidChild("child-a");
    yield* addDroidChild("child-b");
    for (const child of ["sub-1", "sub-9"]) {
      yield* addPrimeChild(
        "parent-b",
        child,
        "2026-06-02T12:02:00.000Z",
        "2026-06-02T12:03:00.000Z",
      );
    }
    const done = yield* Deferred.make<void>();
    const reactors: string[] = [];
    const orchestrator = {
      streamReactorEvents: (reactor: string) => {
        reactors.push(reactor);
        return Stream.make(
          finished("droid", "child-a", "thread-1"),
          finished("prime-agent", "rlm:provider-thread-2:sub-1", "thread-2"),
        ).pipe(Stream.ensuring(Deferred.succeed(done, undefined)));
      },
    } as unknown as Orchestrator.OrchestratorV2["Service"];

    const childWork = yield* ChildWork.ChildWork;
    yield* childWork.start().pipe(Effect.provideService(Orchestrator.OrchestratorV2, orchestrator));
    yield* Deferred.await(done);

    expect(reactors).toEqual(["lifecycle"]);
    expect(yield* ledgerKeys).toEqual(["droid:child-a", "prime:sub-1"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("counts a Prime child once after its thread moves to another session", () =>
  Effect.gen(function* () {
    yield* addThread(2, "prime-agent", "mistral/zai-glm-5-3");
    // Within a second of the thread, so it still matches the thread by its start time.
    yield* usePrimeSession("parent-old", "2026-06-02T12:00:00.400Z");
    yield* addPrimeChild(
      "parent-old",
      "sub-1",
      "2026-06-02T12:02:00.000Z",
      "2026-06-02T12:03:00.000Z",
    );
    const childWork = yield* ChildWork.ChildWork;
    expect((yield* childWork.children()).children).toHaveLength(1);

    yield* usePrimeSession("parent-new", "2026-06-02T13:00:00.000Z");
    // Its own session is gone too, which is nothing left to read rather than a failed read.
    yield* addPrimeChild(
      "parent-missing",
      "sub-2",
      "2026-06-02T12:02:00.000Z",
      "2026-06-02T12:03:00.000Z",
    );

    const after = yield* childWork.children();
    expect([after.children.length, after.complete]).toEqual([1, true]);
  }).pipe(Effect.provide(layer)),
);

it.effect("answers with what it could read, and reads again until that is all of it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const fs = yield* FileSystem.FileSystem;
    yield* addThread(1, "droid", "glm-5.3");
    yield* addDroidChild("child-a");
    yield* sql`
      INSERT INTO orchestration_v2_projection_subagents ${sql.insert({
        subagent_id: "child-a",
        thread_id: "thread-1",
        run_id: "run-1",
        parent_node_id: "node-1",
        provider: "droid",
        driver: "droid",
        origin: "provider_native",
        status: "completed",
        completed_at: "2026-06-01T12:06:00.000Z",
        updated_at: "2026-06-01T12:06:00.000Z",
        payload_json: JSON.stringify({ nativeTaskRef: { nativeId: "child-a" }, model: null }),
      })}
    `;
    // A directory where the ledger goes can be neither read nor written.
    const ledger = yield* ledgerFile;
    yield* fs.makeDirectory(ledger, { recursive: true });
    const wrapped = yield* WrappedService.WrappedService;

    const partial = yield* wrapped.read();
    expect(partial.tasks).toHaveLength(1);
    expect(partial.programs).toBeUndefined();

    yield* fs.remove(ledger, { recursive: true });
    const whole = yield* wrapped.read();
    expect(whole.programs).toBe(1);
    expect(yield* ledgerKeys).toEqual(["droid:child-a"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("never overwrites what it cannot read in the ledger", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const ledger = yield* ledgerFile;
    const childWork = yield* ChildWork.ChildWork;
    const newer = { driver: "a-later-driver", endedAt: 1 };
    yield* fs.makeDirectory(path.dirname(ledger), { recursive: true });
    yield* fs.writeFileString(ledger, JSON.stringify({ "later:1": newer }));
    yield* usePrimeSession("parent-b", "2026-06-02T12:00:00.000Z");
    yield* addPrimeChild(
      "parent-b",
      "sub-1",
      "2026-06-02T12:02:00.000Z",
      "2026-06-02T12:03:00.000Z",
    );

    expect((yield* childWork.children()).complete).toBe(true);
    expect(JSON.parse(yield* fs.readFileString(ledger))).toMatchObject({ "later:1": newer });
    expect(yield* ledgerKeys).toEqual(["later:1", "prime:sub-1"]);

    yield* fs.writeFileString(ledger, "{ half a ledger");
    expect((yield* childWork.children()).complete).toBe(false);
    const aside = (yield* fs.readDirectory(path.dirname(ledger))).find((name) =>
      name.startsWith("wrapped-child-work.json.unreadable-"),
    );
    expect(yield* fs.readFileString(path.join(path.dirname(ledger), aside!))).toBe(
      "{ half a ledger",
    );
    expect(yield* ledgerKeys).toEqual(["prime:sub-1"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("reads what Droid's and Prime's own children ran from their session files", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* addThread(1, "droid", "glm-5.3");
    yield* addThread(2, "prime-agent", "mistral/zai-glm-5-3");
    // Brought over from T3's first version, so it names no Prime session.
    yield* addThread(3, "prime-agent", "mistral/zai-glm-5-3");
    // Enough prompts for a report, on a model nothing prices.
    yield* addThread(4, "codex", "gpt-unpriced");
    yield* addThread(5, "codex", "gpt-unpriced");

    for (const child of ["child-a", "child-gone", "child-auto"]) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_subagents ${sql.insert({
          subagent_id: child,
          thread_id: "thread-1",
          run_id: "run-1",
          parent_node_id: "node-1",
          provider: "droid",
          driver: "droid",
          origin: "provider_native",
          status: "completed",
          completed_at: "2026-06-01T12:06:00.000Z",
          updated_at: "2026-06-01T12:06:00.000Z",
          payload_json: JSON.stringify({ nativeTaskRef: { nativeId: child }, model: null }),
        })}
      `;
    }
    yield* writeSessionFile([".factory", "sessions", "-repo", "child-a.settings.json"], {
      model: "claude-opus-5-5",
      inclusiveTokenUsage: { inputTokens: 100_000, cacheReadTokens: 900_000, outputTokens: 0 },
    });

    // Droid's router left only its own name in the settings.
    yield* writeSessionFile([".factory", "sessions-archive", "-repo", "child-auto.settings.json"], {
      model: "auto",
    });
    yield* writeSessionFile([".factory", "sessions-archive", "-repo", "child-auto.jsonl"], {
      type: "message",
      message: { role: "assistant", modelId: "claude-opus-5-5" },
    });

    const parent = yield* writeSessionFile(
      [".prime", "agent", "sessions", "parent-b.jsonl"],
      primeHeader("2026-06-02T12:00:00.000Z"),
      primeReply("2026-06-02T12:01:00.000Z", 7_000_000),
      // Answers the turn below, which stored no token counts.
      primeReply("2026-06-02T12:11:00.000Z", 1_000_000),
    );
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_threads ${sql.insert({
        provider_thread_id: "provider-thread-2",
        thread_id: "thread-2",
        provider: "prime-agent",
        driver: "prime-agent",
        status: "idle",
        updated_at: "2026-06-02T12:00:00.000Z",
        payload_json: JSON.stringify({ nativeThreadRef: { nativeId: parent } }),
      })}
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_provider_turns ${sql.insert({
        provider_turn_id: "turn-2b",
        thread_id: "thread-2",
        provider_thread_id: "provider-thread-2",
        node_id: "node-2b",
        ordinal: 2,
        status: "completed",
        started_at: "2026-06-02T12:10:00.000Z",
        completed_at: "2026-06-02T12:12:00.000Z",
        payload_json: JSON.stringify({ model: "mistral/zai-glm-5-3" }),
      })}
    `;
    yield* addPrimeChild(
      "parent-b",
      "sub-1",
      "2026-06-02T12:02:00.000Z",
      "2026-06-02T12:03:00.000Z",
    );
    yield* writeSessionFile(
      [".prime", "agent", "sessions", "parent-c.jsonl"],
      primeHeader("2026-06-03T12:00:00.400Z"),
      primeReply("2026-06-03T12:01:00.000Z", 1),
    );
    yield* addPrimeChild(
      "parent-c",
      "sub-2",
      "2026-06-03T12:02:00.000Z",
      "2026-06-03T12:03:00.000Z",
    );

    const wrapped = yield* WrappedService.WrappedService;
    const history = yield* wrapped.read();

    const name = (index: number | undefined) =>
      index === undefined ? null : history.models[index]!.name;
    expect(history.tasks.map(({ from, to, native }) => [name(from), name(to), native])).toEqual(
      expect.arrayContaining([
        ["GLM 5.3", "Opus 5.5", 1],
        ["GLM 5.3", "Opus 5.5", 1],
        ["GLM 5.3", null, 1],
        ["GLM 5.3", "Kimi K3", 1],
        ["GLM 5.3", "Kimi K3", 1],
      ]),
    );
    expect(history.tasks).toHaveLength(5);

    const report = buildWrappedReport([history], "UTC");
    expect(report.childrenWithoutModel).toBe(1);
    expect(report.spend?.models.map(({ model, usd }) => [model.name, usd])).toEqual([
      // Three recorded turns and the recovered one.
      ["GLM 5.3", 40],
      ["Opus 5.5", 10],
      ["Kimi K3", 10],
    ]);

    // Once read, a child stays counted without its files.
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    yield* fs.remove(path.join(home, ".factory"), { recursive: true });
    yield* fs.remove(path.join(home, ".prime"), { recursive: true });
    const childWork = yield* ChildWork.ChildWork;
    expect((yield* childWork.children()).children.map(({ model }) => model).sort()).toEqual([
      "claude-opus-5-5",
      "claude-opus-5-5",
      "crofai/kimi-k3",
      "crofai/kimi-k3",
      null,
    ]);
  }).pipe(Effect.provide(layer)),
);
