import { it } from "@effect/vitest";
import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import { buildWrappedReport } from "@t3tools/shared/wrappedReport";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { expect } from "vite-plus/test";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageService from "../usage/UsageService.ts";
import { createOverrideRateTable } from "../usage/usagePricing.ts";
import * as WrappedService from "./WrappedService.ts";

const price = { inputCostPerMillionTokens: 10, outputCostPerMillionTokens: 10 };

const rates = createOverrideRateTable({
  "glm-5.3": price,
  "mistral/zai-glm-5-3": price,
  "claude-opus-5-5": price,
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

const layer = WrappedService.layer.pipe(
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.provide(
    ServerSettings.layerTest({
      usageModelAliases: { "custom:claude-opus-5-5-hub": "claude-opus-5-5" },
    }),
  ),
  Layer.provide(ProviderRegistry.layerEmpty),
  Layer.provide(layerRates),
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

const familiesOfPrompts = (history: WrappedHistory) =>
  history.prompts.filter((_, index) => index % 4 === 0).map((prompt) => prompt.f);

it.effect("merges one model across Droid and Prime, coloured by the provider that ran it", () =>
  Effect.gen(function* () {
    // Droid ran the model first, Prime ran it more.
    yield* addThread(1, "droid", "glm-5.3");
    yield* addThread(2, "prime-agent", "mistral/zai-glm-5-3");
    yield* addThread(3, "prime-agent", "mistral/zai-glm-5-3");
    yield* addThread(4, "prime-agent", "mistral/zai-glm-5-3");
    yield* addThread(5, "droid", "custom:claude-opus-5-5-hub");
    yield* addThread(6, "droid", "claude-opus-5-5");

    const wrapped = yield* WrappedService.WrappedService;
    const history = yield* wrapped.read();

    expect(history.namesByProvider).toBe(1);
    expect(history.models).toEqual(
      expect.arrayContaining([
        { name: "GLM 5.3", family: "droid" },
        { name: "GLM 5.3", family: "prime" },
        { name: "Opus 5.5", family: "claude" },
      ]),
    );
    expect(history.models).toHaveLength(3);
    expect(familiesOfPrompts(history)).toEqual([
      "droid",
      "prime",
      "prime",
      "prime",
      "claude",
      "claude",
    ]);

    const report = buildWrappedReport([history], "UTC");
    expect(report.mainModel?.ranking).toEqual([
      { model: { name: "GLM 5.3", family: "prime" }, days: 4 },
      { model: { name: "Opus 5.5", family: "claude" }, days: 2 },
    ]);
    expect(report.families?.map(({ shares }) => shares)).toEqual([
      { droid: 1 },
      { prime: 1 },
      { prime: 1 },
      { prime: 1 },
      { claude: 1 },
      { claude: 1 },
    ]);
    expect(report.spend?.models).toEqual([
      { model: { name: "GLM 5.3", family: "prime" }, usd: 40 },
      { model: { name: "Opus 5.5", family: "claude" }, usd: 20 },
    ]);
  }).pipe(Effect.provide(layer)),
);
