import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import type { ThreadUsageWatch, UsageWatchSettings } from "@t3tools/contracts/threadUsageWatch";
import {
  collectAgentUsageLimits,
  collectModelHeadroom,
  isModelSpent,
  type AgentLimitAccount,
  type ModelHeadroom,
  type WatchedLimitSources,
  watchedLimitSources,
  watchesAccount,
} from "@t3tools/shared/agentUsageLimits";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { visibleModels } from "../mcp/OrchestratorMcpService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { evaluateUsageWatch, usageNoticeLines } from "../orchestration-v2/usageWatch.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

export class UsageWatchFailedError extends Schema.TaggedError<UsageWatchFailedError>()(
  "UsageWatchFailedError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read or change this thread's usage watch.";
  }
}

export class UnknownUsageAccountError extends Schema.TaggedError<UnknownUsageAccountError>()(
  "UnknownUsageAccountError",
  { account: Schema.String },
) {
  override get message(): string {
    return `T3 Code reads no limits for "${this.account}". Pass an account's id or provider from action read.`;
  }
}

export interface UsageReadings {
  readonly accounts: ReadonlyArray<AgentLimitAccount>;
  readonly headroom: ReadonlyArray<ModelHeadroom>;
}

type WatchedThread = Pick<OrchestrationV2AppThread, "projectId" | "modelSelection">;

export class UsageWatchService extends Context.Service<
  UsageWatchService,
  {
    /** The limits T3 Code last read, from memory. Never asks a provider or hub. */
    readonly accounts: (thread: WatchedThread) => Effect.Effect<ReadonlyArray<AgentLimitAccount>>;
    readonly headroom: (thread: WatchedThread) => Effect.Effect<ReadonlyArray<ModelHeadroom>>;
    /** Whether a turn on the thread's model would stop on its usage limit, by the last readings. */
    readonly modelSpent: (thread: WatchedThread) => Effect.Effect<boolean>;
    readonly sources: (
      thread: WatchedThread,
      watch: Pick<UsageWatchSettings, "scope" | "accounts">,
    ) => Effect.Effect<WatchedLimitSources>;
    readonly read: (
      threadId: ThreadId,
    ) => Effect.Effect<
      UsageReadings & { readonly thread: OrchestrationV2AppThread },
      UsageWatchFailedError
    >;
    /** Replaces any earlier watch. `past` tells the windows already over a threshold, which send no notice. */
    readonly watch: (
      threadId: ThreadId,
      settings: UsageWatchSettings,
    ) => Effect.Effect<
      { readonly watch: ThreadUsageWatch; readonly past: ReadonlyArray<string> },
      UsageWatchFailedError | UnknownUsageAccountError
    >;
    readonly unwatch: (threadId: ThreadId) => Effect.Effect<boolean, UsageWatchFailedError>;
    readonly status: (
      threadId: ThreadId,
    ) => Effect.Effect<ThreadUsageWatch | null, UsageWatchFailedError>;
  }
>()("t3/usage/UsageWatchService") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const sources = yield* UsageLimitSources.UsageLimitSources;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;

  const readings = Effect.gen(function* () {
    return {
      providers: yield* registry.getProviders,
      sources: yield* sources.current,
      now: DateTime.toEpochMillis(yield* DateTime.now),
    };
  });

  const accounts = Effect.fn("UsageWatchService.accounts")(function* (thread: WatchedThread) {
    return collectAgentUsageLimits({ ...(yield* readings), ...thread.modelSelection });
  });

  const headroom = Effect.fn("UsageWatchService.headroom")(
    function* (thread: WatchedThread) {
      const settings = yield* serverSettings.getSettings;
      const { providers, ...rest } = yield* readings;
      return collectModelHeadroom({
        ...rest,
        providers,
        modelsOf: (provider) =>
          resolveProjectProviderInstanceEnabled(settings, thread.projectId, provider.instanceId)
            ? visibleModels(provider, settings.providerModelPreferences?.[provider.instanceId]).map(
                (model) => model.slug,
              )
            : [],
        exclude: thread.modelSelection,
      });
    },
    // Without settings, a model the user turned off could be offered.
    Effect.orElseSucceed((): ReadonlyArray<ModelHeadroom> => []),
  );

  const loadThread = (threadId: ThreadId) =>
    projections
      .getThread(threadId)
      .pipe(Effect.mapError((cause) => new UsageWatchFailedError({ cause })));

  const setWatch = Effect.fnUntraced(function* (
    threadId: ThreadId,
    watch: ThreadUsageWatch | null,
  ) {
    const uuid = yield* random.uuidV4().pipe(Effect.orDie);
    yield* engine
      .dispatch({
        type: "thread.usage-watch.set",
        commandId: CommandId.make(`server:mcp-usage-watch:${threadId}:${uuid}`),
        threadId,
        watch,
      })
      .pipe(Effect.mapError((cause) => new UsageWatchFailedError({ cause })));
  });

  return UsageWatchService.of({
    accounts,
    headroom,
    modelSpent: Effect.fn("UsageWatchService.modelSpent")(function* (thread) {
      return isModelSpent({ ...(yield* readings), ...thread.modelSelection });
    }),
    sources: Effect.fn("UsageWatchService.sources")(function* (thread, watch) {
      return watchedLimitSources({
        ...(yield* readings),
        ...thread.modelSelection,
        scope: watch.scope,
        accounts: watch.accounts,
      });
    }),
    read: Effect.fn("UsageWatchService.read")(function* (threadId) {
      const thread = yield* loadThread(threadId);
      return {
        thread,
        accounts: yield* accounts(thread),
        headroom: yield* headroom(thread),
      };
    }),
    watch: Effect.fn("UsageWatchService.watch")(function* (threadId, settings) {
      const thread = yield* loadThread(threadId);
      const known = yield* accounts(thread);
      const unknown = settings.accounts?.find(
        (name) => !known.some((account) => watchesAccount([name], account)),
      );
      if (unknown !== undefined) return yield* new UnknownUsageAccountError({ account: unknown });
      const now = yield* DateTime.now;
      const baseline = evaluateUsageWatch({ ...settings, windows: [] }, known);
      const previous = thread.usageWatch;
      const watch: ThreadUsageWatch = {
        ...settings,
        startedAt: DateTime.formatIso(now),
        windows: baseline.windows,
        ...(previous?.pending === undefined ? {} : { pending: previous.pending }),
        ...(previous?.lastNotice === undefined ? {} : { lastNotice: previous.lastNotice }),
      };
      yield* setWatch(threadId, watch);
      return {
        watch,
        past: usageNoticeLines(baseline.changes, DateTime.toEpochMillis(now)).map(
          (line) => line.text,
        ),
      };
    }),
    unwatch: Effect.fn("UsageWatchService.unwatch")(function* (threadId) {
      const thread = yield* loadThread(threadId);
      if (thread.usageWatch == null) return false;
      yield* setWatch(threadId, null);
      return true;
    }),
    status: Effect.fn("UsageWatchService.status")(function* (threadId) {
      return (yield* loadThread(threadId)).usageWatch ?? null;
    }),
  });
});

export const layer = Layer.effect(UsageWatchService, make);
