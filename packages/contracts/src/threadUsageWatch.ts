import * as Schema from "effect/Schema";

import { IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** The calling thread's own model, or every account T3 Code can read. */
export const UsageWatchScope = Schema.Literals(["thread-model", "all"]);
export type UsageWatchScope = typeof UsageWatchScope.Type;

export const UsageWatchSettings = Schema.Struct({
  /** Ascending, without repeats. */
  thresholds: Schema.Array(Schema.Number),
  scope: UsageWatchScope,
  /** Accounts to watch besides the scope's: an account's key, or a provider for all of its accounts. */
  accounts: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  notifyOnReset: Schema.Boolean,
  wakeIdle: Schema.Boolean,
});
export type UsageWatchSettings = typeof UsageWatchSettings.Type;

/** A window past a threshold, kept until it resets so each threshold is told once per period. */
export const UsageWatchWindow = Schema.Struct({
  key: TrimmedNonEmptyString,
  notified: Schema.Array(Schema.Number),
  /** The reading behind the latest notice. */
  usedPercent: Schema.Number,
  resetsAt: Schema.optional(IsoDateTime),
});
export type UsageWatchWindow = typeof UsageWatchWindow.Type;

export const UsageWatchNoticeLine = Schema.Struct({
  key: TrimmedNonEmptyString,
  at: IsoDateTime,
  text: Schema.String,
  /** The line is stale once this passes. */
  staleAt: Schema.optional(IsoDateTime),
});
export type UsageWatchNoticeLine = typeof UsageWatchNoticeLine.Type;

export const UsageWatchDelivery = Schema.Literals(["steer", "turn", "next-turn"]);
export type UsageWatchDelivery = typeof UsageWatchDelivery.Type;

export const ThreadUsageWatch = Schema.Struct({
  ...UsageWatchSettings.fields,
  /** Tells this watch from one that replaced it. */
  startedAt: IsoDateTime,
  windows: Schema.Array(UsageWatchWindow),
  /** Notices no turn has carried yet, newest per window. */
  pending: Schema.optional(Schema.Array(UsageWatchNoticeLine)),
  lastNotice: Schema.optional(
    Schema.Struct({ at: IsoDateTime, text: Schema.String, delivery: UsageWatchDelivery }),
  ),
});
export type ThreadUsageWatch = typeof ThreadUsageWatch.Type;
