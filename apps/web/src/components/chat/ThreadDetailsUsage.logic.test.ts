import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it } from "vite-plus/test";

import { poolSources, resolveThreadDetailsLimits } from "./ThreadDetailsUsage.logic";

const now = Date.parse("2026-10-30T12:00:00.000Z");
const checkedAt = "2026-10-30T11:59:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("claudeAgent");

function limitsAt(usedPercent: number): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent,
        windowDurationMins: 300,
        resetsAt: "2026-10-30T13:17:00.000Z",
      },
    ],
  };
}

const unsupported: ServerProviderUsageLimits = {
  checkedAt,
  windows: [],
  unavailable: { reason: "unsupported" },
};

function claudeInstance(usageLimits: ServerProviderUsageLimits): ServerProvider {
  return {
    instanceId,
    driver: claude,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "customEndpoint",
      label: "Custom API endpoint",
      endpoint: "http://127.0.0.1:8317",
    },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
}

interface HubAccountInput {
  readonly id: string;
  readonly driver?: ProviderDriverKind;
  readonly models?: readonly string[];
  readonly limits: ServerProviderUsageLimits;
}

function hub(
  label: string,
  accounts: readonly HubAccountInput[],
  origin = "http://127.0.0.1:8317",
): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make(label),
    kind: "cliproxy",
    label,
    origin,
    checkedAt,
    accounts: accounts.map((account) => ({
      id: account.id,
      driver: account.driver ?? claude,
      ...(account.models ? { models: account.models } : {}),
      usageLimits: account.limits,
    })),
  };
}

function shown(
  own: ServerProviderUsageLimits,
  sources: readonly UsageLimitSourceSnapshot[],
  model: string | null,
) {
  const resolved = resolveThreadDetailsLimits(
    instanceId,
    model,
    [claudeInstance(own)],
    sources,
    now,
  );
  if (resolved?.kind !== "pool") return resolved;
  return {
    kind: resolved.kind,
    rows: resolved.windows.map((window) => ({
      label: window.label,
      left: window.remainingPercent,
      accounts: window.members.length,
      from: poolSources(window),
    })),
  };
}

const droid = ProviderDriverKind.make("droid");
const droidId = ProviderInstanceId.make("droid");
const opusHub = "custom:claude-opus-5-5-hub";

function droidInstance(
  usageLimits: ServerProviderUsageLimits,
  models: readonly object[],
): ServerProvider {
  return {
    instanceId: droidId,
    driver: droid,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: models as ServerProvider["models"],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
}

function droidModel(slug: string, endpoint?: string, routeModelId?: string): object {
  return {
    slug,
    name: slug,
    isCustom: true,
    byok: true,
    capabilities: null,
    endpoint,
    routeModelId,
  };
}

function droidServedModel(slug: string): object {
  return { slug, name: slug, isCustom: false, capabilities: null };
}

function resolveDroid(
  model: string,
  models: readonly object[],
  own: ServerProviderUsageLimits,
  sources: readonly UsageLimitSourceSnapshot[],
) {
  return resolveThreadDetailsLimits(droidId, model, [droidInstance(own, models)], sources, now);
}

function poolRows(resolved: ReturnType<typeof resolveThreadDetailsLimits>) {
  return resolved?.kind === "pool"
    ? resolved.windows.map((window) => ({
        label: window.label,
        left: window.remainingPercent,
        accounts: window.members.length,
        paced: window.pace !== null,
      }))
    : resolved;
}

describe("Droid models follow the hub their endpoint names", () => {
  it("pools the hub's accounts, never Factory limits, for a model with a hub endpoint", () => {
    const sources = [
      hub("Hub", [{ id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) }]),
    ];
    const models = [droidModel(opusHub, "http://127.0.0.1:8317", "claude-opus-5-5")];
    expect(poolRows(resolveDroid(opusHub, models, limitsAt(50), sources))).toEqual([
      { label: "Session", left: 90, accounts: 1, paced: true },
    ]);
  });

  it("pools only the hub accounts that serve the model", () => {
    const sources = [
      hub("Hub", [
        { id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) },
        { id: "b.json", models: ["claude-haiku-5-5"], limits: limitsAt(80) },
      ]),
    ];
    const models = [droidModel(opusHub, "http://127.0.0.1:8317", "claude-opus-5-5")];
    expect(poolRows(resolveDroid(opusHub, models, limitsAt(50), sources))).toEqual([
      { label: "Session", left: 90, accounts: 1, paced: true },
    ]);
  });

  it("shows no bar for a model whose endpoint no hub serves", () => {
    const sources = [
      hub("Hub", [{ id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) }]),
    ];
    const models = [droidModel(opusHub, "http://127.0.0.1:8347", "claude-opus-5-5")];
    expect(resolveDroid(opusHub, models, limitsAt(50), sources)).toBeNull();
  });

  it("keeps Factory limits for a model Droid serves itself", () => {
    const sources = [
      hub("Hub", [{ id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) }]),
    ];
    const models = [droidServedModel("claude-opus-5-5")];
    expect(resolveDroid("claude-opus-5-5", models, limitsAt(50), sources)).toMatchObject({
      kind: "instance",
      limits: { windows: [{ usedPercent: 50 }] },
    });
  });

  it("shows Droid Core windows only on a Droid Core model's card", () => {
    const limits: ServerProviderUsageLimits = {
      checkedAt,
      windows: [
        { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 100 },
        { id: "weeklyCore", kind: "weekly", label: "Droid Core weekly", usedPercent: 2 },
      ],
    };
    const models = [
      droidServedModel("claude-opus-5-5"),
      { ...droidServedModel("mistral-5-flash"), subProvider: "Droid Core" },
    ];
    const labels = (model: string) => {
      const resolved = resolveDroid(model, models, limits, []);
      return resolved?.kind === "instance" ? resolved.limits.windows.map((w) => w.label) : resolved;
    };
    expect(labels("claude-opus-5-5")).toEqual(["Weekly"]);
    expect(labels("mistral-5-flash")).toEqual(["Weekly", "Droid Core weekly"]);
  });

  it("shows no bar for a custom model with no resolvable route, whatever Factory reports", () => {
    const sources = [
      hub("Hub", [{ id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) }]),
    ];
    const unrouted = [droidModel("custom:unrouted")];
    expect(resolveDroid("custom:unrouted", unrouted, limitsAt(50), sources)).toBeNull();
    expect(resolveDroid("custom:unrouted", unrouted, limitsAt(50), [])).toBeNull();
  });

  it("reports a hub that cannot be read as unavailable, not as Factory limits", () => {
    const sources = [{ ...hub("Hub", []), error: "hub unreachable" }];
    const models = [droidModel(opusHub, "http://127.0.0.1:8317", "claude-opus-5-5")];
    expect(resolveDroid(opusHub, models, limitsAt(50), sources)).toMatchObject({
      kind: "instance",
      limits: { windows: [], unavailable: { reason: "probeFailed" } },
    });
  });

  it("reports a hub with no account for the model as unavailable, not as Factory limits", () => {
    const sources = [
      hub("Hub", [{ id: "h.json", models: ["claude-haiku-5-5"], limits: limitsAt(10) }]),
    ];
    const models = [droidModel(opusHub, "http://127.0.0.1:8317", "claude-opus-5-5")];
    expect(resolveDroid(opusHub, models, limitsAt(50), sources)).toMatchObject({
      kind: "instance",
      limits: { windows: [], unavailable: { reason: "probeFailed" } },
    });
  });
});

describe("resolveThreadDetailsLimits", () => {
  it("pools only the accounts the hub routes the model to, even of another driver", () => {
    const sources = [
      hub("Hub", [
        { id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) },
        { id: "c.json", driver: codex, models: ["gpt-5.6-sol"], limits: limitsAt(30) },
      ]),
    ];
    expect(shown(unsupported, sources, "gpt-5.6-sol[1m]")).toEqual({
      kind: "pool",
      rows: [{ label: "Session", left: 70, accounts: 1, from: { hubs: ["Hub"], signedIn: false } }],
    });
  });
});
