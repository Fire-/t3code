import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";

const FACTORY_API_ORIGIN = "https://api.factory.ai";

const RESETS_IN = /resets? (?:in|after) ([^)\n"]+)/i;
// Units are matched without a word boundary so a compact span like "3h7m16s" reads too.
const DURATION_PART =
  /(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi;
const DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
  s: 1_000,
};
// The notice states the delay to the minute at best, so resuming at it exactly can be early.
const RESET_MARGIN_MS = 60_000;

/**
 * The delay in a notice like "usage limit (resets in 2h 26min)" or a model's own "(reset after
 * 3h7m16s)", or undefined when it has none.
 */
export function droidUsageLimitResetDelayMs(notice: string): number | undefined {
  const span = RESETS_IN.exec(notice)?.[1];
  if (span === undefined) return undefined;
  let delayMs = 0;
  for (const [, amount, unit] of span.matchAll(DURATION_PART)) {
    delayMs += Number(amount) * (DURATION_UNIT_MS[unit!.charAt(0).toLowerCase()] ?? 0);
  }
  return delayMs > 0 ? delayMs : undefined;
}

export interface DroidUsageLimitNotice {
  readonly message: string;
  readonly resetAt: string | undefined;
}

/** Droid relays a custom model's error as `BYOK Error: <status> <body>` with the body verbatim. */
const RELAYED_MODEL_ERROR = /^BYOK Error: (\d{3}) (.*)$/;

/** The provider's own message in a relayed error body, or the body itself when it has none. */
function relayedErrorMessage(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    const error = Predicate.isObject(parsed) ? parsed["error"] : undefined;
    const message = Predicate.isObject(error) ? error["message"] : undefined;
    if (Predicate.isString(message) && message.trim().length > 0) return message.trim();
  } catch {
    // Not JSON: the body is the message.
  }
  return body;
}

/**
 * Reads the notice Droid shows right before it ends a turn with `model_usage_exhausted`, or the
 * relayed 429 it shows before a custom model's `model_rate_limited`.
 */
export function droidUsageLimitNotice(
  notice: string,
  receivedAt: DateTime.Utc,
): DroidUsageLimitNotice | undefined {
  const firstLine = notice.trim().split("\n", 1)[0]!.trim();
  const relayed = RELAYED_MODEL_ERROR.exec(firstLine);
  if (relayed !== null && relayed[1] !== "429") return undefined;
  const message = relayed === null ? firstLine : relayedErrorMessage(relayed[2]!);
  if (relayed === null && !/usage limit/i.test(notice)) return undefined;
  const delayMs = droidUsageLimitResetDelayMs(message);
  return {
    message,
    resetAt:
      delayMs === undefined
        ? undefined
        : DateTime.formatIso(DateTime.add(receivedAt, { milliseconds: delayMs + RESET_MARGIN_MS })),
  };
}
const FactoryWindow = Schema.Struct({
  usedPercent: Schema.optional(Schema.Number),
  windowEnd: Schema.optional(Schema.NullOr(Schema.String)),
  unlimited: Schema.optional(Schema.Boolean),
});

const FactoryPool = Schema.Struct({
  fiveHour: Schema.optional(FactoryWindow),
  weekly: Schema.optional(FactoryWindow),
  monthly: Schema.optional(FactoryWindow),
});

const FactoryBillingLimits = Schema.Struct({
  limits: Schema.optional(
    Schema.Struct({
      standard: Schema.optional(FactoryPool),
      core: Schema.optional(FactoryPool),
    }),
  ),
  overagePreference: Schema.optional(Schema.NullOr(Schema.String)),
});

const FactoryComputeUsage = Schema.Struct({
  orgUsageMs: Schema.optional(Schema.Number),
  limitMs: Schema.optional(Schema.Number),
  periodEnd: Schema.optional(Schema.NullOr(Schema.String)),
});

const FACTORY_USAGE_LINK = {
  label: "Factory usage",
  url: "https://app.factory.ai/settings/usage",
} as const;

const POOL_WINDOWS = [
  { key: "fiveHour", kind: "session", label: "5-hour", mins: 300 },
  { key: "weekly", kind: "weekly", label: "Weekly", mins: 10_080 },
  { key: "monthly", kind: "monthly", label: "Monthly", mins: undefined },
] as const;

function poolWindows(
  pool: typeof FactoryPool.Type | undefined,
  core: boolean,
): ServerProviderUsageWindow[] {
  return POOL_WINDOWS.flatMap(({ key, kind, label, mins }) => {
    const window = pool?.[key];
    if (window?.usedPercent === undefined || !Number.isFinite(window.usedPercent)) return [];
    // An uncapped window reads as 0% used with no end, so it has nothing to show.
    if (window.unlimited) return [];
    return [
      {
        id: core ? `${key}Core` : key,
        kind,
        label: core ? `Droid Core ${label.toLowerCase()}` : label,
        usedPercent: clampPercent(window.usedPercent),
        ...(mins === undefined ? {} : { windowDurationMins: mins }),
        ...(window.windowEnd ? { resetsAt: window.windowEnd } : {}),
      },
    ];
  });
}

export function droidUsageResponsesToLimits(
  limits: typeof FactoryBillingLimits.Type | undefined,
  compute: typeof FactoryComputeUsage.Type | undefined,
  checkedAt: string,
): ServerProviderUsageLimits {
  const preference = limits?.overagePreference;
  // Droid Core models fall back to their own pool only when the organization chose that over
  // extra usage, which is Factory's default.
  const corePool =
    preference === undefined || preference === "droidCore" ? limits?.limits?.core : undefined;
  const windows = [...poolWindows(limits?.limits?.standard, false), ...poolWindows(corePool, true)];
  if (
    compute?.orgUsageMs !== undefined &&
    Number.isFinite(compute.orgUsageMs) &&
    compute.limitMs !== undefined &&
    compute.limitMs > 0
  ) {
    windows.push({
      id: "managedComputers",
      kind: "other",
      label: "Managed computers",
      usedPercent: clampPercent((compute.orgUsageMs / compute.limitMs) * 100),
      ...(compute.periodEnd ? { resetsAt: compute.periodEnd } : {}),
    });
  }
  return windows.length > 0
    ? { ...makeUsageLimits({ checkedAt, windows }), externalUsage: FACTORY_USAGE_LINK }
    : makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Factory could not report usage limits.",
      });
}

export const readDroidUsageLimits = Effect.fn("readDroidUsageLimits")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const key = environment.FACTORY_API_KEY?.trim();
  if (!key) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message:
        "Add FACTORY_API_KEY to this provider's environment variables to show Factory usage.",
    });
  }
  return yield* Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const readEndpoint = <S extends Schema.Constraint>(schema: S, path: string) =>
      client
        .execute(
          HttpClientRequest.get(`${FACTORY_API_ORIGIN}${path}`).pipe(
            HttpClientRequest.bearerToken(key),
          ),
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
          Effect.option,
          Effect.map(Option.getOrUndefined),
        );
    const [limits, compute] = yield* Effect.all(
      [
        readEndpoint(FactoryBillingLimits, "/api/billing/limits"),
        readEndpoint(FactoryComputeUsage, "/api/organization/compute-usage"),
      ],
      { concurrency: 2 },
    );
    return droidUsageResponsesToLimits(limits, compute, checkedAt);
  }).pipe(
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() =>
      makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Factory could not report usage limits.",
      }),
    ),
  );
});
