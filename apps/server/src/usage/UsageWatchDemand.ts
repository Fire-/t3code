import {
  mergeWatchedLimitSources,
  type WatchedLimitSources,
} from "@t3tools/shared/agentUsageLimits";
import {
  getBackgroundActivityPresetSettings,
  resolveServerBackgroundActivitySettings,
} from "@t3tools/shared/backgroundActivitySettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";

const NOTHING = mergeWatchedLimitSources([]);

/** The readings active usage watches need. Their periodic checks run even with no client open. */
export class UsageWatchDemand extends Context.Service<
  UsageWatchDemand,
  {
    readonly current: Effect.Effect<WatchedLimitSources>;
    readonly set: (needed: Iterable<WatchedLimitSources>) => Effect.Effect<void>;
  }
>()("t3/usage/UsageWatchDemand") {}

export const layer = Layer.effect(
  UsageWatchDemand,
  Effect.gen(function* () {
    const ref = yield* Ref.make(NOTHING);
    return UsageWatchDemand.of({
      current: Ref.get(ref),
      set: Effect.fn("UsageWatchDemand.set")(function* (needed) {
        yield* Ref.set(ref, mergeWatchedLimitSources(needed));
      }),
    });
  }),
);

/**
 * What the periodic checks may read for watches now. A locked screen does not pause them, since
 * agents keep working and are steered from other devices; low power and heat still do.
 */
export const makeDue = Effect.gen(function* () {
  // Optional so provider and hub layers built alone in tests still construct.
  const demand = yield* Effect.serviceOption(UsageWatchDemand);
  const policy = yield* BackgroundPolicy.BackgroundPolicy;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  if (Option.isNone(demand)) return Effect.succeed(NOTHING);
  const activity = serverSettings.getSettings.pipe(
    Effect.map(resolveServerBackgroundActivitySettings),
    Effect.orElseSucceed(() => getBackgroundActivityPresetSettings("balanced")),
  );
  return Effect.gen(function* () {
    const needed = yield* demand.value.current;
    if (needed.instanceIds.size === 0 && needed.sourceIds.size === 0) return NOTHING;
    const { hostPower } = yield* policy.snapshot;
    const settings = { ...(yield* activity), pauseWhenHostLocked: false };
    return BackgroundPolicy.isHostConstrained(hostPower, settings) ? NOTHING : needed;
  });
});
