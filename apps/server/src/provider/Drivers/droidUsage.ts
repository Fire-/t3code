import type { UsageTokenTotals } from "@t3tools/contracts/usage";
import {
  readDroidCustomModelRoutes,
  type DroidCustomModelRoute,
} from "@t3tools/provider-droid/server";
import type { DroidSettings } from "@t3tools/provider-droid/settings";
import {
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import * as DroidUsageHistory from "../../usage/DroidUsageHistory.ts";
import type {
  DroidChildSession,
  DroidSubagentRow,
  DroidTurnRow,
} from "../../usage/DroidUsageHistory.ts";

export type { DroidChildSession, DroidSubagentRow, DroidTurnRow };

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function nonZero(totals: UsageTokenTotals): UsageTokenTotals | null {
  return totalTokens(totals) > 0 ? totals : null;
}

/**
 * A turn's recorded `turnTokenUsage`. Its `inputTokens` already holds cache reads and writes,
 * and `reasoningTokens` is part of `outputTokens`.
 */
export function droidTurnTotals(usageJson: string | null): UsageTokenTotals | null {
  if (usageJson === null) return null;
  const parsed = decodeJson(usageJson);
  if (parsed._tag === "None" || !Predicate.isObject(parsed.value)) return null;
  const usage = parsed.value;
  if (usage.usageStatus === "unavailable") return null;
  const cachedInputTokens = tokenCount(usage.cachedInputTokens);
  const cacheCreationTokens = tokenCount(usage.cacheCreationTokens);
  const outputTokens = tokenCount(usage.outputTokens);
  return nonZero({
    uncachedInputTokens: Math.max(
      0,
      tokenCount(usage.inputTokens) - cachedInputTokens - cacheCreationTokens,
    ),
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens: Math.min(tokenCount(usage.reasoningTokens), outputTokens),
  });
}

/**
 * A Droid session's own `tokenUsage` counts. Unlike a turn's usage, `inputTokens` here excludes
 * cache reads and writes; `thinkingTokens` is part of `outputTokens`.
 */
export function droidChildTotals(tokenUsage: unknown): UsageTokenTotals | null {
  if (!Predicate.isObject(tokenUsage)) return null;
  const outputTokens = tokenCount(tokenUsage.outputTokens);
  return nonZero({
    uncachedInputTokens: tokenCount(tokenUsage.inputTokens),
    cachedInputTokens: tokenCount(tokenUsage.cacheReadTokens),
    cacheCreationTokens: tokenCount(tokenUsage.cacheCreationTokens),
    outputTokens,
    reasoningTokens: Math.min(tokenCount(tokenUsage.thinkingTokens), outputTokens),
  });
}

/**
 * The model a Droid model id is priced as. A custom model prices as the upstream model its
 * settings entry sends to; an unlisted hub id such as `custom:claude-opus-5-5-hub` as the model
 * it names.
 */
export function droidRateModel(
  model: string,
  routes: ReadonlyArray<DroidCustomModelRoute> = [],
): string {
  if (!model.startsWith("custom:")) return model;
  const route = routes.find((entry) => entry.id === model);
  if (route !== undefined) return route.model;
  return model.slice("custom:".length).replace(/-hub$/, "");
}

/**
 * The row name for a Droid model id: a custom model shows the upstream model it prices as,
 * marked `(hub)` for a hub route and `(custom)` otherwise.
 */
export function droidDisplayModel(
  model: string,
  routes: ReadonlyArray<DroidCustomModelRoute> = [],
): string {
  if (!model.startsWith("custom:")) return model;
  return `${droidRateModel(model, routes)} (${model.endsWith("-hub") ? "hub" : "custom"})`;
}

const DISPLAY_MARK = / \((?:hub|custom)\)$/;

const recordTime = (completedAt: string | null, startedAt: string | null): number | null => {
  for (const value of [completedAt, startedAt]) {
    if (value === null) continue;
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
};

const recordModel = (model: string, routes: ReadonlyArray<DroidCustomModelRoute>) => {
  const display = droidDisplayModel(model, routes);
  const rateModel = droidRateModel(model, routes);
  return rateModel === display ? { model: display } : { model: display, rateModel };
};

/** Hosts Droid serves an open model from when its routing list names none. */
const DEFAULT_OPEN_MODEL_HOSTS = ["baseten", "fireworks", "databricks"] as const;

// Baseten names open models under their publisher's organization.
const BASETEN_ORGS: ReadonlyArray<readonly [prefix: string, org: string]> = [
  ["deepseek-", "deepseek-ai"],
  ["glm-", "zai-org"],
  ["kimi-", "moonshotai"],
];

/**
 * The public rate-table keys for a Droid open model on each host, in host order. Exact keys
 * only, so a host's variant such as `-fast` never prices the standard model.
 */
export function droidHostRateModels(model: string, hosts: ReadonlyArray<string>): string[] {
  const id = model.trim().toLowerCase();
  const org = BASETEN_ORGS.find(([prefix]) => id.startsWith(prefix))?.[1];
  if (org === undefined) return [];
  return hosts.flatMap((host) => {
    switch (host) {
      case "fireworks": {
        const name = id.replaceAll(".", "p");
        return [`fireworks_ai/${name}`, `fireworks_ai/accounts/fireworks/models/${name}`];
      }
      case "baseten":
        return [`baseten/${org}/${id}`];
      case "databricks":
        return [`databricks/databricks-${id.replaceAll(".", "-")}`];
      default:
        return [];
    }
  });
}

export function droidModelHosts(
  routing: ReadonlyMap<string, ReadonlyArray<string>>,
  model: string,
): ReadonlyArray<string> {
  return routing.get(model) ?? DEFAULT_OPEN_MODEL_HOSTS;
}

/** Droid's per-model host list from its cached feature flags (`configs.provider_routing.models`). */
export function droidProviderRouting(flagsJson: string): Map<string, ReadonlyArray<string>> {
  const routing = new Map<string, ReadonlyArray<string>>();
  const parsed = decodeJson(flagsJson);
  if (parsed._tag === "None" || !Predicate.isObject(parsed.value)) return routing;
  const configs = parsed.value.configs;
  const providerRouting = Predicate.isObject(configs) ? configs.provider_routing : undefined;
  const models = Predicate.isObject(providerRouting) ? providerRouting.models : undefined;
  if (!Predicate.isObject(models)) return routing;
  for (const [model, hosts] of Object.entries(models)) {
    if (!Array.isArray(hosts)) continue;
    routing.set(model, hosts.filter(Predicate.isString));
  }
  return routing;
}

const withHostRates = (rateModels: ReadonlyArray<string>) =>
  rateModels.length === 0 ? {} : { rateModelFallbacks: rateModels };

export function droidUsageRecords(input: {
  readonly turns: readonly DroidTurnRow[];
  readonly subagents: readonly DroidSubagentRow[];
  readonly children: ReadonlyMap<string, DroidChildSession>;
  readonly routes: (instanceId: string) => ReadonlyArray<DroidCustomModelRoute>;
  readonly hosts?: (instanceId: string, model: string) => ReadonlyArray<string>;
}): UsageRecord[] {
  const records: UsageRecord[] = [];
  const hostRates = (instanceId: string, model: string) =>
    withHostRates(droidHostRateModels(model, input.hosts?.(instanceId, model) ?? []));
  for (const turn of input.turns) {
    const totals = droidTurnTotals(turn.usageJson);
    const timestampMs = recordTime(turn.completedAt, turn.startedAt);
    if (totals === null || timestampMs === null) continue;
    const model = turn.model ?? "unknown";
    records.push({
      provider: "droid",
      timestampMs,
      ...recordModel(model, input.routes(turn.instanceId)),
      ...hostRates(turn.instanceId, model),
      sessionId: turn.sessionId,
      totals,
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey: `droid:turn:${turn.providerTurnId}`,
    });
  }
  for (const subagent of input.subagents) {
    if (subagent.childSessionId === null) continue;
    const child = input.children.get(subagent.childSessionId);
    const totals = child === undefined ? null : droidChildTotals(child.tokenUsage);
    const timestampMs = recordTime(subagent.completedAt, subagent.startedAt);
    if (totals === null || timestampMs === null) continue;
    // Same model, same price: a sub-agent shares its model's row with the main agent.
    const model = child?.model ?? subagent.parentModel ?? "unknown";
    records.push({
      provider: "droid",
      timestampMs,
      ...recordModel(model, input.routes(subagent.instanceId)),
      ...hostRates(subagent.instanceId, model),
      sessionId: subagent.childSessionId,
      totals,
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey: `droid:subagent:${subagent.subagentId}`,
    });
  }
  return records;
}

const STATE_DATABASE_FILE_NAME = "statev2.sqlite";

/** Reads the per-turn usage T3 records for Droid turns; Droid's own files keep only session totals. */
export const droidUsageReader: ProviderUsageReader<
  DroidSettings,
  DroidUsageHistory.DroidUsageHistory | FileSystem.FileSystem | Path.Path
> = {
  kind: "scan",
  provider: "droid",
  rateModel: (model) => droidRateModel(model.replace(DISPLAY_MARK, "")),
  scan: Effect.fn("droidUsageReader.scan")(function* ({ instances, windowStartMs, stateDir }) {
    if (stateDir === undefined || instances.length === 0) return [];
    const history = yield* DroidUsageHistory.DroidUsageHistory;
    const path = yield* Path.Path;
    const dbPath = path.join(stateDir, STATE_DATABASE_FILE_NAME);
    const read = yield* history
      .read({
        sinceIso: DateTime.formatIso(DateTime.makeUnsafe(Math.max(0, windowStartMs))),
        instanceIds: instances.map(({ instanceId }) => instanceId),
      })
      .pipe(Effect.result);
    if (read._tag === "Failure") {
      return [{ dir: stateDir, status: "failed", message: read.failure.message, files: null }];
    }
    const { turns, subagents } = read.success;
    const fileSystem = yield* FileSystem.FileSystem;
    const routesByInstance = new Map<string, ReadonlyArray<DroidCustomModelRoute>>();
    const routingByInstance = new Map<string, ReadonlyMap<string, ReadonlyArray<string>>>();
    const children = new Map<string, DroidChildSession>();
    for (const instance of instances) {
      routesByInstance.set(
        instance.instanceId,
        yield* readDroidCustomModelRoutes(instance.environment),
      );
      const home =
        instance.environment["HOME"]?.trim() || instance.environment["USERPROFILE"]?.trim();
      if (home) {
        // Without Droid's routing flags, open models fall back to the default host order.
        const flags = yield* fileSystem
          .readFileString(path.join(home, ".factory", "cache", "feature-flags.json"))
          .pipe(Effect.option);
        if (flags._tag === "Some") {
          routingByInstance.set(instance.instanceId, droidProviderRouting(flags.value));
        }
      }
      const requests = subagents.flatMap((subagent) =>
        subagent.instanceId === instance.instanceId && subagent.childSessionId !== null
          ? [{ id: subagent.childSessionId, completed: subagent.completedAt !== null }]
          : [],
      );
      if (!home || requests.length === 0) continue;
      for (const [id, session] of yield* history.readChildSessions(home, requests)) {
        children.set(id, session);
      }
    }
    const records = droidUsageRecords({
      turns,
      subagents,
      children,
      routes: (instanceId) => routesByInstance.get(instanceId) ?? [],
      hosts: (instanceId, model) =>
        droidModelHosts(routingByInstance.get(instanceId) ?? new Map(), model),
    });
    return [{ dir: stateDir, files: [{ path: dbPath, records }] }];
  }),
};
