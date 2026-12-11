import type { UsageTokenTotals } from "@t3tools/contracts";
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

export const DROID_SUBAGENT_MODEL_SUFFIX = " (sub-agent)";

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

const recordTime = (completedAt: string | null, startedAt: string | null): number | null => {
  for (const value of [completedAt, startedAt]) {
    if (value === null) continue;
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
};

const withRateModel = (model: string, rateModel: string) =>
  rateModel === model ? {} : { rateModel };

export function droidUsageRecords(input: {
  readonly turns: readonly DroidTurnRow[];
  readonly subagents: readonly DroidSubagentRow[];
  readonly children: ReadonlyMap<string, DroidChildSession>;
  readonly routes: (instanceId: string) => ReadonlyArray<DroidCustomModelRoute>;
}): UsageRecord[] {
  const records: UsageRecord[] = [];
  for (const turn of input.turns) {
    const totals = droidTurnTotals(turn.usageJson);
    const timestampMs = recordTime(turn.completedAt, turn.startedAt);
    if (totals === null || timestampMs === null) continue;
    const model = turn.model ?? "unknown";
    records.push({
      provider: "droid",
      timestampMs,
      model,
      ...withRateModel(model, droidRateModel(model, input.routes(turn.instanceId))),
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
    const ownModel = child?.model ?? subagent.parentModel ?? "unknown";
    const model = `${ownModel}${DROID_SUBAGENT_MODEL_SUFFIX}`;
    records.push({
      provider: "droid",
      timestampMs,
      model,
      rateModel: droidRateModel(ownModel, input.routes(subagent.instanceId)),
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
  rateModel: (model) =>
    model.endsWith(DROID_SUBAGENT_MODEL_SUFFIX)
      ? droidRateModel(model.slice(0, -DROID_SUBAGENT_MODEL_SUFFIX.length))
      : droidRateModel(model),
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
    const routesByInstance = new Map<string, ReadonlyArray<DroidCustomModelRoute>>();
    const children = new Map<string, DroidChildSession>();
    for (const instance of instances) {
      routesByInstance.set(
        instance.instanceId,
        yield* readDroidCustomModelRoutes(instance.environment),
      );
      const home =
        instance.environment["HOME"]?.trim() || instance.environment["USERPROFILE"]?.trim();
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
    });
    return [{ dir: stateDir, files: [{ path: dbPath, records }] }];
  }),
};
