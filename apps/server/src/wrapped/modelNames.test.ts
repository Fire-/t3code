import { ServerProvider } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { makeModelResolver } from "./modelNames.ts";

const decodeProvider = Schema.decodeUnknownSync(ServerProvider);
const provider = (
  driver: string,
  models: ReadonlyArray<readonly [slug: string, name: string]>,
  instanceId = driver,
) =>
  decodeProvider({
    instanceId,
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-28T00:00:00.000Z",
    models: models.map(([slug, name]) => ({ slug, name, isCustom: false, capabilities: null })),
  });

/** Every counted (driver, model) pair of one real year, and what each one is called. */
const YEAR = [
  ["droid", "claude-opus-5-5", "Opus 5.5", "claude"],
  ["prime-agent", "mistral/zai-glm-5-3", "GLM 5.3", "prime"],
  ["droid", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", "droid"],
  ["droid", "custom:claude-opus-5-5-hub", "Opus 5.5 Hub", "claude"],
  ["droid", "glm-5.3-flash", "GLM 5.3 Flash", "droid"],
  ["droid", "claude-haiku-5-5", "Haiku 5.5", "claude"],
  ["prime-agent", "crofai-262k/kimi-k3", "Kimi K3", "prime"],
  ["droid", "gemini-4-neon", "Gemini 4 Neon", "gemini"],
  ["droid", "kimi-k3.1-pro", "Kimi K3.1 Pro", "droid"],
  ["droid", "auto", null, "droid"],
  ["prime-agent", "crofai/kimi-k3", "Kimi K3", "prime"],
  ["droid", "custom:claude-haiku-5-5-hub", "Haiku 5.5 Hub", "claude"],
  ["opencode", "crofai/kimi-k3-262k", null, "opencode"],
  ["prime-agent", "local-general/qwen3.6-35b-a3b-vl-mtp-mxfp8", "Qwen3.6 35B A3B", "prime"],
  ["droid", "custom:Inkling-2-Mini-(local)-0", "Inkling 2 Mini", "droid"],
  ["droid", "gpt-6-luna", "GPT-6 Luna", "codex"],
  ["droid", "kimi-k3", "Kimi K3", "droid"],
  ["prime-agent", "mistral/deepseek-v4-1-flash-1017", "DeepSeek V4.1 Flash", "prime"],
  ["prime-agent", "prime-agent", null, "prime"],
  ["prime-agent", "qwen4-local/qwen4-35b-a3b", "Qwen4 35B A3B", "prime"],
  ["droid", "custom:claude-sonnet-5-6-hub", "Sonnet 5.6 Hub", "claude"],
] as const;

/** The names Droid and Prime list these under: prices, dates, hyphens and routes included. */
const LISTS = [
  provider("droid", [
    ["auto", "Auto Model"],
    ["glm-5.3-flash", "GLM-5.3-Flash (0.08x)"],
    ["deepseek-v4.1-flash", "DeepSeek V4.1 Flash 1017 (0.1x, 50% off)"],
    ["kimi-k3", "Kimi K3 (0.4x)"],
    ["custom:claude-opus-5-5-hub", "Opus 5.5 (hub)"],
    ["custom:claude-haiku-5-5-hub", "Haiku 5.5 (hub)"],
    ["custom:claude-sonnet-5-6-hub", "Sonnet 5.6 (hub)"],
    ["custom:Inkling-2-Mini-(local)-0", "Inkling 2 Mini (local)"],
  ]),
  provider("prime-agent", [
    ["mistral/zai-glm-5-3", "GLM-5.3"],
    ["mistral/deepseek-v4-1-flash-1017", "DeepSeek V4.1 Flash"],
    ["qwen4-local/qwen4-35b-a3b", "Qwen4 35B-A3B (local)"],
    // A list repeats the id for a model it has no name for.
    ["crofai/kimi-k3", "crofai/kimi-k3"],
  ]),
];

const resolveAll = (resolver: ReturnType<typeof makeModelResolver>) =>
  YEAR.map(([driver, id]) => {
    const named = resolver.name(id, driver);
    return [driver, id, named?.name ?? null, resolver.family(driver, named?.slug ?? id)];
  });

describe("makeModelResolver for Droid and Prime", () => {
  it("names every model of a real year from its id when no list has it", () => {
    expect(resolveAll(makeModelResolver(new Map(), []))).toEqual(YEAR);
  });

  it("gives the same names from the providers' lists", () => {
    const listedHubs: Record<string, string> = {
      "custom:claude-opus-5-5-hub": "Opus 5.5 (hub)",
      "custom:claude-haiku-5-5-hub": "Haiku 5.5 (hub)",
      "custom:claude-sonnet-5-6-hub": "Sonnet 5.6 (hub)",
    };
    expect(resolveAll(makeModelResolver(new Map(), LISTS))).toEqual(
      YEAR.map(([driver, id, name, family]) => [driver, id, listedHubs[id] ?? name, family]),
    );
  });

  it("calls an aliased proxy model what the model it proxies is called", () => {
    const hubs = ["claude-opus-5-5", "claude-haiku-5-5", "claude-sonnet-5-6"];
    const resolver = makeModelResolver(new Map(hubs.map((id) => [`custom:${id}-hub`, id])), LISTS);

    for (const id of hubs) {
      expect(resolver.name(`custom:${id}-hub`, "droid")).toEqual(resolver.name(id, "droid"));
    }
    expect(hubs.map((id) => resolver.name(`custom:${id}-hub`, "droid")?.name)).toEqual([
      "Opus 5.5",
      "Haiku 5.5",
      "Sonnet 5.6",
    ]);
  });

  it("knows a provider instance by its driver, and reads that instance's list first", () => {
    const resolver = makeModelResolver(new Map(), [
      provider("droid", [["custom:mine", "Default list"]]),
      provider("droid", [["custom:mine", "Work list"]], "droid-work"),
    ]);

    expect(resolver.name("custom:mine", "droid-work")?.name).toBe("Work list");
    expect(resolver.family("droid-work", "custom:mine")).toBe("droid");
  });

  it("leaves other drivers' unlisted models unnamed", () => {
    const resolver = makeModelResolver(new Map(), [
      ...LISTS,
      provider("pi", [["private-model", "Private Model"]]),
      provider("opencode", [["crofai/kimi-k3", "Kimi K3"]], "opencode-work"),
    ]);

    // Droid and Prime listing a model does not name it for anyone else.
    for (const [driver, id] of [
      ["pi", "private-model"],
      ["pi", "glm-5.3-flash"],
      ["claudeAgent", "custom:claude-opus-5-5-hub"],
      ["opencode-work", "crofai/kimi-k3"],
    ] as const) {
      expect(resolver.name(id, driver)).toBeNull();
    }
    expect(resolver.name("auto", "cursor")).toBeNull();
    expect(resolver.family("pi", "private-model")).toBe("pi");
    // An instance the user added still has no family of its own.
    expect(resolver.family("opencode-work", "crofai/kimi-k3")).toBe("other");
  });

  it("reads a model's maker from its name, not from its provider's path", () => {
    const resolver = makeModelResolver(new Map(), []);

    expect(
      [
        "ollama/qwen3-coder",
        "ollama/llama3:8b",
        "anthropic/some-router",
        "openrouter/anthropic/claude-opus-5-5",
      ].map((id) => resolver.maker("opencode", id)),
    ).toEqual(["other", "muse", "other", "claude"]);
  });
});
