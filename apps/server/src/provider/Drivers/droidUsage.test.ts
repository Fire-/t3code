import { describe, expect, it } from "vite-plus/test";

import {
  droidChildTotals,
  droidDisplayModel,
  droidHostRateModels,
  droidModelHosts,
  droidProviderRouting,
  droidRateModel,
  droidTurnTotals,
  droidUsageReader,
  droidUsageRecords,
  type DroidSubagentRow,
  type DroidTurnRow,
} from "./droidUsage.ts";

const routes = [
  {
    id: "custom:claude-opus-5-5-hub",
    model: "claude-opus-5-5",
    provider: "anthropic",
    endpoint: "http://127.0.0.1:8317",
  },
  {
    id: "custom:Inkling-2-Mini-(local)-0",
    model: "inkling-2-mini",
    provider: "generic-chat-completion-api",
    endpoint: "http://127.0.0.1:8347",
  },
];

const turn = (overrides: Partial<DroidTurnRow> = {}): DroidTurnRow => ({
  providerTurnId: "provider-turn:1",
  instanceId: "droid",
  sessionId: "session-1",
  model: "claude-opus-5-5",
  startedAt: "2026-12-10T10:00:00.000Z",
  completedAt: "2026-12-10T10:05:00.000Z",
  usageJson: JSON.stringify({
    usageScope: "main_agent",
    inputTokens: 181638,
    cachedInputTokens: 157766,
    cacheCreationTokens: 23494,
    outputTokens: 7325,
    reasoningTokens: 4171,
    hasSubagents: false,
    usageStatus: "complete",
  }),
  ...overrides,
});

const subagent = (overrides: Partial<DroidSubagentRow> = {}): DroidSubagentRow => ({
  subagentId: "node:subagent:1",
  instanceId: "droid",
  childSessionId: "child-1",
  parentModel: "custom:claude-opus-5-5-hub",
  startedAt: "2026-12-10T10:01:00.000Z",
  completedAt: "2026-12-10T10:03:00.000Z",
  ...overrides,
});

describe("droidTurnTotals", () => {
  it("splits input into uncached, cache reads, and cache writes without double counting", () => {
    expect(droidTurnTotals(turn().usageJson)).toEqual({
      uncachedInputTokens: 378,
      cachedInputTokens: 157766,
      cacheCreationTokens: 23494,
      outputTokens: 7325,
      reasoningTokens: 4171,
    });
  });

  it("skips missing, unavailable, malformed, and zero usage", () => {
    expect(droidTurnTotals(null)).toBeNull();
    expect(droidTurnTotals("{ not json")).toBeNull();
    expect(
      droidTurnTotals(JSON.stringify({ usageStatus: "unavailable", hasSubagents: false })),
    ).toBeNull();
    expect(
      droidTurnTotals(JSON.stringify({ usageStatus: "complete", inputTokens: 0, outputTokens: 0 })),
    ).toBeNull();
  });

  it("keeps a partial turn's counted tokens", () => {
    expect(
      droidTurnTotals(JSON.stringify({ usageStatus: "partial", inputTokens: 10, outputTokens: 2 })),
    ).toEqual({
      uncachedInputTokens: 10,
      cachedInputTokens: 0,
      cacheCreationTokens: 0,
      outputTokens: 2,
      reasoningTokens: 0,
    });
  });
});

describe("droidChildTotals", () => {
  it("reads a Droid session's own counts, where input excludes cache and thinking is output", () => {
    expect(
      droidChildTotals({
        inputTokens: 28,
        outputTokens: 12858,
        cacheCreationTokens: 65877,
        cacheReadTokens: 659589,
        thinkingTokens: 4560,
        factoryCredits: 287435,
      }),
    ).toEqual({
      uncachedInputTokens: 28,
      cachedInputTokens: 659589,
      cacheCreationTokens: 65877,
      outputTokens: 12858,
      reasoningTokens: 4560,
    });
    expect(droidChildTotals({ inputTokens: 0, outputTokens: 0 })).toBeNull();
    expect(droidChildTotals(undefined)).toBeNull();
  });
});

describe("droidRateModel", () => {
  it("maps a custom model to its upstream model from Droid's settings", () => {
    expect(droidRateModel("custom:claude-opus-5-5-hub", routes)).toBe("claude-opus-5-5");
    expect(droidRateModel("custom:Inkling-2-Mini-(local)-0", routes)).toBe("inkling-2-mini");
  });

  it("strips the custom prefix and hub suffix when settings do not list the model", () => {
    expect(droidRateModel("custom:claude-haiku-5-5-hub")).toBe("claude-haiku-5-5");
    expect(droidRateModel("custom:claude-haiku-5-5-hub", routes)).toBe("claude-haiku-5-5");
  });

  it("leaves Droid's built-in model ids alone", () => {
    expect(droidRateModel("claude-opus-5-5", routes)).toBe("claude-opus-5-5");
    expect(droidRateModel("auto")).toBe("auto");
  });
});

describe("droidDisplayModel", () => {
  it("names a custom model by the upstream model it prices as, marked hub or custom", () => {
    expect(droidDisplayModel("custom:claude-opus-5-5-hub", routes)).toBe("claude-opus-5-5 (hub)");
    expect(droidDisplayModel("custom:claude-haiku-5-5-hub")).toBe("claude-haiku-5-5 (hub)");
    expect(droidDisplayModel("custom:Inkling-2-Mini-(local)-0", routes)).toBe(
      "inkling-2-mini (custom)",
    );
    expect(droidDisplayModel("claude-opus-5-5", routes)).toBe("claude-opus-5-5");
  });

  it("prices a displayed name, so an alias to it keeps its rate", () => {
    expect(droidUsageReader.rateModel?.("claude-opus-5-5 (hub)")).toBe("claude-opus-5-5");
    expect(droidUsageReader.rateModel?.("inkling-2-mini (custom)")).toBe("inkling-2-mini");
    expect(droidUsageReader.rateModel?.("custom:claude-opus-5-5-hub")).toBe("claude-opus-5-5");
    expect(droidUsageReader.rateModel?.("glm-5.3")).toBe("glm-5.3");
  });
});

describe("droidHostRateModels", () => {
  it("names a model's rate keys on each host, in host order, skipping unknown hosts", () => {
    expect(droidHostRateModels("deepseek-v4.1-flash", ["fireworks", "nowhere", "baseten"])).toEqual(
      [
        "fireworks_ai/deepseek-v4p1-flash",
        "fireworks_ai/accounts/fireworks/models/deepseek-v4p1-flash",
        "baseten/deepseek-ai/deepseek-v4.1-flash",
      ],
    );
    expect(droidHostRateModels("glm-5.3-flash", ["databricks"])).toEqual([
      "databricks/databricks-glm-5-3-flash",
    ]);
    expect(droidHostRateModels("kimi-k3.1-pro", ["baseten"])).toEqual([
      "baseten/moonshotai/kimi-k3.1-pro",
    ]);
  });

  it("names no host keys for first-party and custom models", () => {
    expect(droidHostRateModels("claude-opus-5-5", ["databricks"])).toEqual([]);
    expect(droidHostRateModels("gpt-6", ["databricks"])).toEqual([]);
    expect(droidHostRateModels("custom:glm-5.3-hub", ["databricks"])).toEqual([]);
  });
});

describe("droidModelHosts", () => {
  const routing = new Map([["glm-5.3", ["databricks", "baseten"]]]);
  it("uses Droid's routing list, else baseten, fireworks, databricks", () => {
    expect(droidModelHosts(routing, "glm-5.3")).toEqual(["databricks", "baseten"]);
    expect(droidModelHosts(routing, "kimi-k3.1-pro")).toEqual([
      "baseten",
      "fireworks",
      "databricks",
    ]);
  });
});

describe("droidProviderRouting", () => {
  it("reads configs.provider_routing.models and ignores anything malformed", () => {
    const flags = JSON.stringify({
      configs: {
        provider_routing: {
          models: {
            "glm-5.3": ["databricks", "baseten"],
            bad: "databricks",
            mixed: ["baseten", 3],
          },
        },
      },
    });
    expect([...droidProviderRouting(flags)]).toEqual([
      ["glm-5.3", ["databricks", "baseten"]],
      ["mixed", ["baseten"]],
    ]);
    expect(droidProviderRouting("not json").size).toBe(0);
    expect(droidProviderRouting(JSON.stringify({ configs: {} })).size).toBe(0);
  });
});

describe("droidUsageRecords", () => {
  it("makes one record per provider turn, at completion time, with a stable dedupe key", () => {
    const records = droidUsageRecords({
      turns: [
        turn({ model: "custom:claude-opus-5-5-hub" }),
        turn({ providerTurnId: "provider-turn:2", completedAt: null }),
        turn({ providerTurnId: "provider-turn:3", usageJson: null }),
      ],
      subagents: [],
      children: new Map(),
      routes: () => routes,
    });
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      provider: "droid",
      model: "claude-opus-5-5 (hub)",
      rateModel: "claude-opus-5-5",
      sessionId: "session-1",
      timestampMs: Date.parse("2026-12-10T10:05:00.000Z"),
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey: "droid:turn:provider-turn:1",
    });
    expect(records[1]).toMatchObject({
      model: "claude-opus-5-5",
      timestampMs: Date.parse("2026-12-10T10:00:00.000Z"),
      dedupeKey: "droid:turn:provider-turn:2",
    });
    expect(records[1]).not.toHaveProperty("rateModel");
  });

  it("gives an open model host rate keys to fall back on", () => {
    const records = droidUsageRecords({
      turns: [turn({ model: "glm-5.3" }), turn({ providerTurnId: "provider-turn:2" })],
      subagents: [],
      children: new Map(),
      routes: () => routes,
      hosts: (instanceId, model) =>
        instanceId === "droid" && model === "glm-5.3" ? ["databricks", "baseten"] : [],
    });
    expect(records[0]).toMatchObject({
      model: "glm-5.3",
      rateModelFallbacks: ["databricks/databricks-glm-5-3", "baseten/zai-org/glm-5.3"],
    });
    expect(records[1]).not.toHaveProperty("rateModelFallbacks");
  });

  it("records a Droid sub-agent under its own model, or the parent's when unknown", () => {
    const records = droidUsageRecords({
      turns: [],
      subagents: [
        subagent(),
        subagent({ subagentId: "node:subagent:2", childSessionId: "child-2" }),
      ],
      children: new Map([
        [
          "child-1",
          {
            model: "claude-haiku-5-5",
            tokenUsage: { inputTokens: 5, outputTokens: 7, cacheReadTokens: 11 },
          },
        ],
        ["child-2", { model: null, tokenUsage: { inputTokens: 3, outputTokens: 4 } }],
      ]),
      routes: () => routes,
    });
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      provider: "droid",
      model: "claude-haiku-5-5",
      sessionId: "child-1",
      timestampMs: Date.parse("2026-12-10T10:03:00.000Z"),
      dedupeKey: "droid:subagent:node:subagent:1",
      totals: {
        uncachedInputTokens: 5,
        cachedInputTokens: 11,
        cacheCreationTokens: 0,
        outputTokens: 7,
        reasoningTokens: 0,
      },
    });
    // Without the child's model it prices as the parent's.
    expect(records[1]).toMatchObject({
      model: "claude-opus-5-5 (hub)",
      rateModel: "claude-opus-5-5",
      sessionId: "child-2",
      dedupeKey: "droid:subagent:node:subagent:2",
    });
    expect(records[0]).not.toHaveProperty("rateModel");
  });

  it("skips a sub-agent whose session usage is unknown or zero", () => {
    expect(
      droidUsageRecords({
        turns: [],
        subagents: [
          subagent(),
          subagent({ subagentId: "b", childSessionId: null }),
          subagent({ subagentId: "c", childSessionId: "zero" }),
        ],
        children: new Map([["zero", { model: "x", tokenUsage: { inputTokens: 0 } }]]),
        routes: () => [],
      }),
    ).toEqual([]);
  });
});
