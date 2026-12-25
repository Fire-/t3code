import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it } from "vite-plus/test";

import {
  collectAgentUsageLimits,
  collectModelHeadroom,
  watchedLimitSources,
} from "./agentUsageLimits.ts";
import { collectProviderUsageLimits } from "./usageLimits.ts";

const now = Date.parse("2026-09-03T12:00:00.000Z");
const checkedAt = "2026-09-03T11:00:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");

const window = (
  id: string,
  usedPercent: number,
  overrides: Partial<ServerProviderUsageWindow> = {},
): ServerProviderUsageWindow => ({ id, kind: "weekly", label: id, usedPercent, ...overrides });

const provider = (
  driver: ProviderDriverKind,
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(driver),
  driver,
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const hubbed = provider(claude, {
  auth: { status: "authenticated", endpoint: "http://hub:8317" },
});
const hub = {
  id: UsageLimitSourceId.make("hub"),
  kind: "cliproxy" as const,
  label: "Home fire@example.com",
  origin: "http://hub:8317",
  endpoint: "http://hub:8317",
  checkedAt,
  accounts: [
    {
      id: "claude-fire@example.com.json",
      driver: claude,
      email: "fire@example.com",
      plan: "Max",
      models: ["claude-opus-5-5", "claude-sonnet-5"],
      usageLimits: {
        checkedAt,
        windows: [
          window("five_hour", 91, { kind: "session" }),
          window("seven_day", 30),
          window("seven_day_sonnet", 97),
        ],
        resetCredits: { availableCount: 2 },
      },
    },
    {
      id: "codex-fire@example.com.json",
      driver: codex,
      email: "fire@example.com",
      models: ["gpt-6.1-sol"],
      usageLimits: { checkedAt, windows: [window("primary", 12, { kind: "session" })] },
    },
  ],
};

describe("collectAgentUsageLimits", () => {
  it("marks the accounts and windows the composer meter shows for a hub model", () => {
    const input = { providers: [hubbed], sources: [hub], now };
    const model = "claude-opus-5-5";
    const accounts = collectAgentUsageLimits({ ...input, instanceId: hubbed.instanceId, model });
    const meter = collectProviderUsageLimits(hubbed.instanceId, [hubbed], [hub], now, model);

    const current = accounts.filter((account) => account.current);
    expect(current.map((account) => account.windows.map((entry) => entry.window))).toEqual(
      meter?.accounts.map((account) => account.limits.windows),
    );
    expect(current[0]).toMatchObject({ driver: claude, plan: "Max", resetCredits: 2 });
    expect(current[0]?.windows.map((entry) => [entry.window.id, entry.limitsThread])).toEqual([
      ["five_hour", true],
      ["seven_day", true],
      ["seven_day_sonnet", false],
    ]);
    expect(accounts.filter((account) => !account.current).map((account) => account.driver)).toEqual(
      [codex],
    );
    // Labels and models reach the agent; `key` stays on the server.
    expect(JSON.stringify(accounts.map(({ key: _key, ...shown }) => shown))).not.toContain("@");
  });

  it("keeps an account's key when a hub reading replaces the native one", () => {
    const native = (readAt: string) =>
      provider(codex, {
        auth: { status: "authenticated", email: "fire@example.com" },
        usageLimits: { checkedAt: readAt, windows: [window("primary", 40)] },
      });
    const keys = (readAt: string) =>
      collectAgentUsageLimits({
        providers: [native(readAt)],
        sources: [hub],
        now,
        instanceId: ProviderInstanceId.make(codex),
        model: "gpt-6.1-sol",
      })
        .filter((account) => account.current)
        .map((account) => account.key);
    expect(keys("2026-09-03T10:00:00.000Z")).toEqual(keys("2026-09-03T11:30:00.000Z"));
  });
});

describe("collectModelHeadroom", () => {
  it("rates each model by its fullest window, on the freest account of its pool", () => {
    const models: Record<string, ReadonlyArray<string>> = {
      [claude]: ["claude-opus-5-5", "claude-sonnet-5"],
      [codex]: ["gpt-6.1-sol", "gpt-6.1-mini"],
    };
    const busier = {
      ...hub.accounts[1]!,
      id: "busy",
      email: "busy@example.com",
      usageLimits: { checkedAt, windows: [window("primary", 99)] },
    };
    const headroom = collectModelHeadroom({
      providers: [
        hubbed,
        provider(codex, { auth: { status: "authenticated", endpoint: "http://hub:8317" } }),
      ],
      sources: [{ ...hub, accounts: [...hub.accounts, busier] }],
      now,
      modelsOf: (entry) => models[entry.driver] ?? [],
      exclude: { instanceId: hubbed.instanceId, model: "claude-opus-5-5" },
    });
    expect(
      headroom.map((entry) => [entry.models[0], entry.window.id, entry.window.usedPercent]),
    ).toEqual([
      ["gpt-6.1-sol", "primary", 12],
      ["claude-sonnet-5", "seven_day_sonnet", 97],
    ]);
  });

  it("counts a model that has a second pool to spend by that pool", () => {
    const cursor = provider(ProviderDriverKind.make("cursor"), {
      usageLimits: {
        checkedAt,
        windows: [window("autoPercentUsed", 100), window("apiPercentUsed", 30)],
      },
    });
    const headroom = collectModelHeadroom({
      providers: [cursor],
      sources: [],
      now,
      modelsOf: () => ["composer-3"],
      exclude: { instanceId: cursor.instanceId, model: "auto" },
    });
    expect(headroom.map((entry) => entry.window.id)).toEqual(["apiPercentUsed"]);
  });
});

describe("watchedLimitSources", () => {
  const native = provider(codex);
  const read = (
    sources: UsageLimitSourceSnapshots,
    scope: "thread-model" | "all",
    entry = hubbed,
  ) => {
    const needed = watchedLimitSources({
      providers: [hubbed, native],
      sources,
      now,
      scope,
      instanceId: entry.instanceId,
      model: "claude-opus-5-5",
    });
    return [[...needed.instanceIds], [...needed.sourceIds]];
  };

  it("covers the thread's own hub or provider, or everything the meter reads", () => {
    const other = {
      ...hub,
      id: UsageLimitSourceId.make("other"),
      origin: "http://other",
      accounts: [],
    };
    const quota = { ...other, id: UsageLimitSourceId.make("quota"), kind: "http" as const };
    expect(read([hub, other], "thread-model")).toEqual([[], ["hub"]]);
    expect(read([other], "thread-model", native)).toEqual([["codex"], []]);
    expect(read([hub, other, quota], "all")).toEqual([
      ["claudeAgent", "codex"],
      ["hub", "other"],
    ]);
    // A hub that failed lists no accounts, and must still be tried again.
    const failed = { ...hub, accounts: [], error: "Could not read the hub." };
    expect(read([failed, other], "thread-model")).toEqual([["claudeAgent"], ["hub"]]);
  });
});
