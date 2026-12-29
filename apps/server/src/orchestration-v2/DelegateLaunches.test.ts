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
import * as Option from "effect/Option";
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

const launches = (models: readonly string[]) =>
  Effect.gen(function* () {
    const service = yield* DelegateLaunches.DelegateLaunches;
    const fibers = yield* Effect.forEach(models, (model) =>
      service
        .acquire(
          droid,
          ThreadId.make("parent"),
          RunAttemptId.make(`attempt:${model}`),
          { release: Effect.void, capacity: models.length },
          model,
        )
        .pipe(Effect.timeoutOption("1 minute"), Effect.forkScoped),
    );
    yield* TestClock.adjust("1 minute");
    const started = yield* Effect.forEach(fibers, Fiber.join);
    return models.filter((_, index) => Option.isSome(started[index]!));
  });

it.effect("a Standard usage limit holds only Droid delegates on Standard models", () =>
  Effect.gen(function* () {
    const service = yield* DelegateLaunches.DelegateLaunches;
    yield* service.observe(droid, usageLimit(2 * DAY), {
      timedRetries: new Map(),
      model: STANDARD,
    });

    expect(yield* service.quotaBlocks).toEqual([[droid, STANDARD]]);
    expect(yield* launches([STANDARD, CORE, CUSTOM])).toEqual([CORE, CUSTOM]);
  }).pipe(Effect.scoped, Effect.provide(layer(provider([])))),
);

it.effect("a Droid Core model waits only until either allowance reopens", () =>
  Effect.gen(function* () {
    const service = yield* DelegateLaunches.DelegateLaunches;
    yield* service.observe(droid, usageLimit(3 * DAY), { timedRetries: new Map(), model: CORE });
    expect(yield* service.quotaBlocks).toEqual([[droid, CORE]]);

    yield* TestClock.adjust(2 * DAY);
    expect(yield* service.quotaBlocks).toEqual([]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layer(provider([weekly("weekly", 100, 3 * DAY), weekly("weeklyCore", 100, 2 * DAY)])),
    ),
  ),
);
