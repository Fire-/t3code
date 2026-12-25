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
  isModelSpent,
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
    // Labels and models reach the agent; `key` is a hash.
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

  it("keeps a hub account's key when the same native login goes away, and holds no e-mail", () => {
    const native = provider(claude, {
      auth: { status: "authenticated", email: "fire@example.com" },
    });
    const keys = (
      providers: ReadonlyArray<ServerProvider>,
      sources: UsageLimitSourceSnapshots = [hub],
    ) =>
      collectAgentUsageLimits({
        providers: [...providers, { ...hubbed, instanceId: ProviderInstanceId.make("ember") }],
        sources,
        now,
        instanceId: ProviderInstanceId.make("ember"),
        model: "claude-opus-5-5",
      }).map((account) => account.key);
    expect(keys([native])).toEqual(keys([{ ...native, enabled: false }]));
    const { email: _email, ...unnamed } = hub.accounts[0]!;
    const all = [...keys([native]), ...keys([], [{ ...hub, accounts: [unnamed] }])];
    expect(new Set(all).size).toBe(3);
    expect(all.join()).not.toMatch(/@|fire/);
  });

  it("marks only a direct login's own account, and still lists the others", () => {
    const login = (instance: string, limits: ServerProvider["usageLimits"]) =>
      provider(codex, {
        instanceId: ProviderInstanceId.make(instance),
        auth: { status: "authenticated", email: `${instance}@example.com` },
        usageLimits: limits,
      });
    const own = login("codex", { checkedAt, windows: [window("primary", 11)] });
    const work = login("codex_work", { checkedAt, windows: [window("primary", 97)] });
    const input = { sources: [hub], now, instanceId: own.instanceId, model: "gpt-6.1-sol" };
    const read = (...providers: ReadonlyArray<ServerProvider>) =>
      collectAgentUsageLimits({ ...input, providers }).map((account) => [
        account.current,
        account.windows.map((entry) => [entry.window.usedPercent, entry.limitsThread]),
      ]);
    expect(read(work, own)).toEqual([
      [true, [[11, true]]],
      [false, [[97, false]]],
      [false, [[12, false]]],
      [false, expect.anything()],
    ]);
    const watched = (...providers: ReadonlyArray<ServerProvider>) => {
      const needed = watchedLimitSources({ ...input, providers, scope: "thread-model" });
      return [[...needed.instanceIds], [...needed.sourceIds]];
    };
    expect(watched(work, own)).toEqual([["codex"], []]);
    // Its own reading failed: it is the one to try again.
    expect(watched(work, login("codex", undefined))).toEqual([["codex"], []]);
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

  it("offers a direct login only on its own account's quota", () => {
    const direct = provider(claude, {
      auth: { status: "authenticated", email: "other@example.com" },
      usageLimits: { checkedAt, windows: [window("seven_day", 100)] },
    });
    const offered = (accounts: typeof hub.accounts) =>
      collectModelHeadroom({
        providers: [direct],
        sources: [{ ...hub, accounts }],
        now,
        modelsOf: () => ["claude-opus-5-5"],
        exclude: { instanceId: ProviderInstanceId.make(codex), model: "gpt-6.1-sol" },
      }).map((entry) => entry.window.usedPercent);
    expect(offered(hub.accounts)).toEqual([]);
    // The hub reads the same account, later than the login did.
    const own = {
      ...hub.accounts[0]!,
      email: "other@example.com",
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [window("seven_day", 20)],
        resetCredits: { availableCount: 0 },
      },
    };
    const unread = { ...direct, usageLimits: undefined };
    expect(
      collectModelHeadroom({
        providers: [unread],
        sources: [{ ...hub, accounts: [own] }],
        now,
        modelsOf: () => ["claude-opus-5-5"],
        exclude: { instanceId: ProviderInstanceId.make(codex), model: "gpt-6.1-sol" },
      }).map((entry) => entry.window.usedPercent),
    ).toEqual([20]);
  });
});

describe("isModelSpent", () => {
  it("is true only once every account the thread can use is out", () => {
    const model = "claude-opus-5-5";
    const used = (usedPercent: number, email: string) => ({
      ...hub.accounts[0]!,
      id: email,
      email,
      usageLimits: {
        checkedAt,
        windows: [window("seven_day", usedPercent)],
        resetCredits: { availableCount: 0 },
      },
    });
    const spent = (
      instance: ServerProvider,
      ...accounts: UsageLimitSourceSnapshots[number]["accounts"]
    ) =>
      isModelSpent({
        providers: [instance],
        sources: [{ ...hub, accounts }],
        now,
        instanceId: instance.instanceId,
        model,
      });
    expect(spent(hubbed, used(100, "a@example.com"))).toBe(true);
    expect(spent(hubbed, used(100, "a@example.com"), used(20, "b@example.com"))).toBe(false);
    expect(spent(hubbed)).toBe(false);
    // A direct login cannot fall back on another account's quota.
    const direct = provider(claude, {
      auth: { status: "authenticated", email: "a@example.com" },
      usageLimits: { checkedAt, windows: [window("seven_day", 100)] },
    });
    expect(spent(direct, used(20, "b@example.com"))).toBe(true);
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

  it("reads a named account by its login, or by the hubs that can", () => {
    const login = provider(claude, {
      auth: { status: "authenticated", email: "fire@example.com" },
      usageLimits: { checkedAt, windows: [window("seven_day", 20)] },
    });
    const input = { now, instanceId: native.instanceId, model: "gpt-6.1-sol" };
    const named = (
      name: string,
      providers: ReadonlyArray<ServerProvider>,
      sources: UsageLimitSourceSnapshots,
    ) => {
      const needed = watchedLimitSources({
        ...input,
        providers: [native, ...providers],
        sources,
        scope: "thread-model",
        accounts: [name],
      });
      return [[...needed.instanceIds], [...needed.sourceIds]];
    };
    const key = collectAgentUsageLimits({ ...input, providers: [native, login], sources: [] }).find(
      (account) => account.driver === claude,
    )!.key;
    const claudeHub = { ...hub, accounts: [hub.accounts[0]!] };
    const failed = { ...hub, accounts: [], error: "Could not read the hub." };

    expect(named(key, [login], [claudeHub])).toEqual([["codex", "claudeAgent"], []]);
    expect(named(key, [], [claudeHub])).toEqual([["codex"], ["hub"]]);
    expect(named(key, [], [failed])).toEqual([["codex"], ["hub"]]);
    expect(named(claude, [login], [claudeHub])).toEqual([["codex", "claudeAgent"], ["hub"]]);
    expect(named(claude, [login], [failed])).toEqual([["codex", "claudeAgent"], ["hub"]]);
  });
});
