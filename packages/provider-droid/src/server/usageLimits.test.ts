import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import {
  droidUsageLimitNotice,
  droidUsageLimitResetDelayMs,
  droidUsageResponsesToLimits,
  readDroidUsageLimits,
} from "./usageLimits.ts";
import { droidUsagePool } from "@t3tools/shared/usageLimits";

const checkedAt = "2026-11-05T00:00:00.000Z";

const fullBillingResponse = {
  usesTokenRateLimitsBilling: true,
  hasActiveSubscription: true,
  limits: {
    standard: {
      fiveHour: {
        usedPercent: 16,
        windowEnd: "2026-11-06T04:57:51.096Z",
        secondsRemaining: 15601,
      },
      weekly: {
        usedPercent: 5,
        windowEnd: "2026-11-12T06:50:00.793Z",
        secondsRemaining: 540731,
      },
      monthly: {
        usedPercent: 96,
        windowEnd: "2026-11-14T03:07:43.512Z",
        secondsRemaining: 700194,
      },
    },
    core: {
      fiveHour: { usedPercent: 0, windowEnd: null, secondsRemaining: null },
      weekly: { usedPercent: 0, windowEnd: null, secondsRemaining: null },
      monthly: { usedPercent: 0, windowEnd: null, secondsRemaining: null },
    },
  },
  overagePreference: "extraUsage",
  canManageOverage: true,
  extraUsageBalanceCents: 0,
  extraUsageAllowed: true,
};

const fullComputeResponse = {
  orgUsageMs: 6856947,
  limitMs: 288000000,
  overageAllowed: false,
  overagePreference: false,
  periodStart: "2026-10-13T20:23:51.000Z",
  periodEnd: "2026-11-13T08:00:00.000Z",
};

describe("Droid usage limits", () => {
  it("maps full billing and compute responses to standard, Droid Core, and compute windows", () => {
    const limits = droidUsageResponsesToLimits(fullBillingResponse, fullComputeResponse, checkedAt);
    expect(limits.windows.map(({ id }) => id)).toEqual([
      "fiveHour",
      "fiveHourCore",
      "weekly",
      "weeklyCore",
      "monthly",
      "monthlyCore",
      "managedComputers",
    ]);
    expect(limits.windows.filter((window) => droidUsagePool(window) === "standard")).toEqual([
      {
        id: "fiveHour",
        kind: "session",
        label: "5-hour",
        usedPercent: 16,
        windowDurationMins: 300,
        resetsAt: "2026-11-06T04:57:51.096Z",
      },
      {
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 5,
        windowDurationMins: 10080,
        resetsAt: "2026-11-12T06:50:00.793Z",
      },
      {
        id: "monthly",
        kind: "monthly",
        label: "Monthly",
        usedPercent: 96,
        resetsAt: "2026-11-14T03:07:43.512Z",
      },
    ]);
    expect(limits.windows.find((window) => window.id === "monthlyCore")).toEqual({
      id: "monthlyCore",
      kind: "monthly",
      label: "Droid Core monthly",
      usedPercent: 0,
    });
    const managedComputers = limits.windows[6];
    expect(managedComputers).toMatchObject({
      id: "managedComputers",
      kind: "other",
      label: "Managed computers",
      resetsAt: "2026-11-13T08:00:00.000Z",
    });
    expect(managedComputers?.usedPercent).toBeCloseTo(2.380884375);
    expect(managedComputers).not.toHaveProperty("windowDurationMins");
    expect(limits.externalUsage).toEqual({
      label: "Factory usage",
      url: "https://app.factory.ai/settings/usage",
    });
    expect(limits.unavailable).toBeUndefined();
  });

  it("adds the Droid Core pool whatever the overage preference says, skipping uncapped windows", () => {
    const billing = {
      limits: {
        standard: fullBillingResponse.limits.standard,
        core: {
          fiveHour: { usedPercent: 0, windowEnd: null },
          weekly: { usedPercent: 2, windowEnd: "2026-11-07T00:00:00.000Z" },
          monthly: { usedPercent: 0, windowEnd: null, unlimited: true },
        },
      },
      overagePreference: "extraUsage",
    };
    const limits = droidUsageResponsesToLimits(billing, undefined, checkedAt);
    expect(limits.windows.map(({ id, label }) => [id, label, droidUsagePool({ id })])).toEqual([
      ["fiveHour", "5-hour", "standard"],
      ["fiveHourCore", "Droid Core 5-hour", "core"],
      ["weekly", "Weekly", "standard"],
      ["weeklyCore", "Droid Core weekly", "core"],
      ["monthly", "Monthly", "standard"],
    ]);
    expect(limits.windows[3]).toEqual({
      id: "weeklyCore",
      kind: "weekly",
      label: "Droid Core weekly",
      usedPercent: 2,
      windowDurationMins: 10080,
      resetsAt: "2026-11-07T00:00:00.000Z",
    });
  });

  it("omits resetsAt when Factory reports a null window end", () => {
    const limits = droidUsageResponsesToLimits(
      {
        limits: {
          standard: {
            fiveHour: { usedPercent: 16, windowEnd: null },
            weekly: { usedPercent: 5, windowEnd: "2026-11-12T06:50:00.793Z" },
            monthly: { usedPercent: 96, windowEnd: "2026-11-14T03:07:43.512Z" },
          },
        },
      },
      undefined,
      checkedAt,
    );
    expect(limits.windows).toHaveLength(3);
    const fiveHour = limits.windows.find((window) => window.id === "fiveHour");
    expect(fiveHour).toMatchObject({
      id: "fiveHour",
      kind: "session",
      label: "5-hour",
      usedPercent: 16,
      windowDurationMins: 300,
    });
    expect(fiveHour).not.toHaveProperty("resetsAt");
  });

  it.effect("requires FACTORY_API_KEY before any request", () =>
    Effect.gen(function* () {
      const limits = yield* readDroidUsageLimits({}).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("must not request limits without a key")),
        ),
      );
      expect(limits.unavailable?.reason).toBe("unsupported");
      expect(limits.unavailable?.message).toContain("FACTORY_API_KEY");
      expect(limits.windows).toEqual([]);
    }),
  );

  it.effect("keeps one endpoint's windows when the other fails", () =>
    Effect.gen(function* () {
      const requests: Array<{ readonly url: string; readonly authorization: string | undefined }> =
        [];
      const client = HttpClient.make((request) => {
        requests.push({ url: request.url, authorization: request.headers.authorization });
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            request.url.endsWith("/api/billing/limits")
              ? new Response(JSON.stringify(fullBillingResponse), { status: 200 })
              : new Response(JSON.stringify({ error: "unavailable" }), { status: 500 }),
          ),
        );
      });
      const limits = yield* readDroidUsageLimits({ FACTORY_API_KEY: " test-key " }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      expect(limits.windows.map((window) => window.id)).toEqual([
        "fiveHour",
        "fiveHourCore",
        "weekly",
        "weeklyCore",
        "monthly",
        "monthlyCore",
      ]);
      expect(requests.map((request) => request.url).sort()).toEqual([
        "https://api.factory.ai/api/billing/limits",
        "https://api.factory.ai/api/organization/compute-usage",
      ]);
      expect(requests.map((request) => request.authorization)).toEqual([
        "Bearer test-key",
        "Bearer test-key",
      ]);
    }),
  );

  it.each([
    ["5-hour", "You've reached your 5-hour standard usage limit (resets in 2h 26min) and", 146],
    ["weekly", "You've reached your weekly standard usage limit (resets in 10h 6min) ...", 606],
    ["days", "You've reached your monthly standard usage limit (resets in 3 days) ...", 3 * 1440],
    ["one day", "your monthly standard usage limit (resets in 1 day) ...", 1440],
    ["minutes only", "your 5-hour standard usage limit (resets in 45min) ...", 45],
  ])("reads the reset delay of a %s usage-limit notice", (_name, notice, minutes) => {
    expect(droidUsageLimitResetDelayMs(notice)).toBe(minutes * 60_000);
  });

  it.each([
    ["hours, minutes and seconds", "Please try again later. (reset after 3h7m16s)", 11_236_000],
    ["minutes and seconds", "Please try again later. (reset after 7m16s)", 436_000],
    ["seconds only", "Please try again later. (reset after 30s)", 30_000],
    ["hours only", "Please try again later. (reset after 2h)", 7_200_000],
    ["hours and seconds", "Please try again later. (reset after 1h5s)", 3_605_000],
    [
      "a hub notice Droid relays",
      'BYOK Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later. (reset after 3h7m16s)"}}',
      11_236_000,
    ],
  ])("reads the reset delay of a %s rate-limit notice", (_name, notice, millis) => {
    expect(droidUsageLimitResetDelayMs(notice)).toBe(millis);
  });

  it.each([
    "You've reached your monthly standard usage limit and your balance is empty.",
    "Droid resets in a moment.",
    "Please try again later. (reset after a while)",
  ])("finds no reset delay in %j", (notice) => {
    expect(droidUsageLimitResetDelayMs(notice)).toBeUndefined();
  });

  const receivedAt = DateTime.makeUnsafe("2026-12-11T00:43:00.000Z");

  it("reads a relayed hub 429 as a notice with the hub's own message and a reset a minute late", () => {
    expect(
      droidUsageLimitNotice(
        'BYOK Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later. (reset after 3h7m16s)"}}\n\nIf this persists, verify your custom model configuration in settings.',
        receivedAt,
      ),
    ).toEqual({
      message:
        "This request would exceed your account's rate limit. Please try again later. (reset after 3h7m16s)",
      resetAt: "2026-12-11T03:51:16.000Z",
    });
  });

  it("reads a relayed usage-limit 429 by its inner message", () => {
    expect(
      droidUsageLimitNotice(
        'BYOK Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"usage limit (resets in 2h 26min)"}}\n\nIf this persists, verify your custom model configuration in settings.',
        receivedAt,
      ),
    ).toEqual({ message: "usage limit (resets in 2h 26min)", resetAt: "2026-12-11T03:10:00.000Z" });
  });

  it("keeps a relayed 429 without a reset as a notice with no reset", () => {
    expect(
      droidUsageLimitNotice(
        'BYOK Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Too many requests."}}',
        receivedAt,
      ),
    ).toEqual({ message: "Too many requests.", resetAt: undefined });
  });

  it.each([
    'BYOK Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal error (reset after 3h)"}}',
    'Custom model "Hub" does not map to a built-in model, so it does not inherit model-specific prompts.',
  ])("takes %j for no limit notice", (notice) => {
    expect(droidUsageLimitNotice(notice, receivedAt)).toBeUndefined();
  });
});
