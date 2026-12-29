import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { UsageDay, UsageResolution } from "./usage.ts";

export const DictationUsageInput = Schema.Struct({
  sinceDay: UsageDay,
  untilDay: UsageDay,
  /** The viewer's IANA zone; days are bucketed in it. */
  timeZone: TrimmedNonEmptyString,
  resolution: Schema.optional(UsageResolution),
  sinceTime: Schema.optional(TrimmedNonEmptyString),
  untilTime: Schema.optional(TrimmedNonEmptyString),
});
export type DictationUsageInput = typeof DictationUsageInput.Type;

/** Dictations of one period that used the same transcription and cleanup models. */
export const DictationUsageBucket = Schema.Struct({
  day: UsageDay,
  hourStart: Schema.optional(TrimmedNonEmptyString),
  model: Schema.String,
  cleanupModel: Schema.NullOr(Schema.String),
  dictations: NonNegativeInt,
  audioMs: NonNegativeInt,
  words: NonNegativeInt,
});
export type DictationUsageBucket = typeof DictationUsageBucket.Type;

export const DictationUsage = Schema.Struct({
  buckets: Schema.Array(DictationUsageBucket),
  /** Set by clients for a server that predates the dictation log. */
  unsupported: Schema.optionalKey(Schema.Literal(true)),
});
export type DictationUsage = typeof DictationUsage.Type;

export class DictationUsageError extends Schema.TaggedError<DictationUsageError>()(
  "DictationUsageError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "Could not read the dictation log.";
  }
}
