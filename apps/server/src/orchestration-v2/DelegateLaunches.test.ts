import { it } from "@effect/vitest";
import { RunAttemptId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";

const droid = ProviderInstanceId.make("droid");
const driver = ProviderDriverKind.make("droid");
const STANDARD = "claude-haiku-5-5";
const CORE = "glm-5.3-flash";
const CUSTOM = "custom:hub-opus";
const DAY = 86_400_000;
const SHORT_RESET = 4 * 60_000;
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const model = (slug: string, extra: object = {}) => ({
  slug,
  name: slug,
  isCustom: false,
  capabilities: null,
  ...extra,
});

const weekly = (id: string, usedPercent: number, resetsAt: number): ServerProviderUsageWindow => ({
  id,
  kind: "weekly",
  label: id,
  usedPercent,
  resetsAt: iso(resetsAt),
});

const provider = (windows: readonly ServerProviderUsageWindow[]): ServerProvider => ({
  instanceId: droid,
  driver,
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  version: null,
  checkedAt: iso(1_000),
  models: [
    model(STANDARD),
    model(CORE, { subProvider: "Droid Core" }),
    model(CUSTOM, { isCustom: true, byok: true }),
  ],
  slashCommands: [],
  skills: [],
  ...(windows.length > 0 && { usageLimits: { checkedAt: iso(1_000), windows } }),
});

const usageLimit = (resetAt: number) =>
  ({
    id: TurnItemId.make("usage-limit"),
    providerThreadId: null,
    startedAt: null,
    status: "failed",
    failure: {
      class: "usage_limit",
      message: "Usage limit reached",
      code: null,
      retryable: null,
      resetAt: iso(resetAt),
    },
    updatedAt: DateTime.makeUnsafe(0),
  }) as const;

const layer = (current: ServerProvider) => {
  const instance = {
    instanceId: droid,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: "droid" },
    displayName: undefined,
    enabled: true,
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed({ provider: driver, packageName: null, update: null }),
      getSnapshot: Effect.succeed(current),
      refresh: Effect.succeed(current),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    },
    orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
    textGeneration: {} as ProviderInstance["textGeneration"],
  } satisfies ProviderInstance;
  const instances = Layer.effect(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (empty) =>
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        ...empty,
        listInstances: Effect.succeed([instance]),
        getInstance: (id) => Effect.succeed(id === droid ? instance : undefined),
      }),
    ),
  ).pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty));
  const providers = Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.map(ProviderRegistry.ProviderRegistry, (base) =>
      ProviderRegistry.ProviderRegistry.of({ ...base, getProviders: Effect.succeed([current]) }),
    ),
  ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
  return DelegateLaunches.layer.pipe(Layer.provide(Layer.mergeAll(instances, providers)));
};

const launch = (model: string, attempt: string) =>
  Effect.gen(function* () {
    const service = yield* DelegateLaunches.DelegateLaunches;
    const grant = yield* service.acquire(
      droid,
      ThreadId.make("parent"),
      RunAttemptId.make(`attempt:${attempt}`),
      { release: Effect.void, capacity: 4 },
      model,
    );
    return yield* grant.valid;
  }).pipe(Effect.scoped);

it.effect.each([2, 3])(
  "a %s-day Standard usage limit fails fast without blocking other Droid pools",
  (days) =>
    Effect.gen(function* () {
      const service = yield* DelegateLaunches.DelegateLaunches;
      yield* service.observe(droid, usageLimit(days * DAY), {
        timedRetries: new Map(),
        model: STANDARD,
      });

      expect(yield* service.quotaBlocks).toEqual([]);
      expect(yield* Effect.flip(launch(STANDARD, `standard-${days}`))).toMatchObject({
        _tag: "DelegateQuotaExceeded",
        resetAt: iso(days * DAY),
      });
      expect(yield* launch(CORE, `core-${days}`)).toBe(true);
      expect(yield* launch(CUSTOM, `custom-${days}`)).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(layer(provider([])))),
);

it.effect("a Droid Core usage limit fails fast without blocking Standard delegates", () =>
  Effect.gen(function* () {
    const service = yield* DelegateLaunches.DelegateLaunches;
    yield* service.observe(droid, usageLimit(3 * DAY), { timedRetries: new Map(), model: CORE });

    expect(yield* service.quotaBlocks).toEqual([]);
    expect(yield* Effect.flip(launch(CORE, "held-core"))).toMatchObject({
      _tag: "DelegateQuotaExceeded",
      resetAt: iso(3 * DAY),
    });
    expect(yield* launch(STANDARD, "standard-after-core")).toBe(true);
    expect(yield* launch(CUSTOM, "custom-after-core")).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(layer(provider([])))),
);

it.effect("a short Droid pool reset parks and launches after the reset", () =>
  Effect.gen(function* () {
    const service = yield* DelegateLaunches.DelegateLaunches;
    const reset = SHORT_RESET;
    yield* service.observe(droid, usageLimit(reset), {
      timedRetries: new Map(),
      model: STANDARD,
    });

    expect(yield* service.quotaBlocks).toEqual([[droid, STANDARD]]);
    const waiting = yield* launch(STANDARD, "short-reset").pipe(Effect.forkScoped);
    yield* TestClock.adjust("1 minute");
    expect(waiting.pollUnsafe()).toBeUndefined();
    expect(yield* service.quotaBlocks).toEqual([[droid, STANDARD]]);

    yield* TestClock.adjust("3 minutes");
    expect(yield* Fiber.join(waiting)).toBe(true);
    expect(yield* service.quotaBlocks).toEqual([]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layer(provider([weekly("weekly", 100, SHORT_RESET), weekly("weeklyCore", 100, 3 * DAY)])),
    ),
  ),
);
