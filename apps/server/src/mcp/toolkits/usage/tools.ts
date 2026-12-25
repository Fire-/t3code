import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import { UsageWatchDelivery, UsageWatchScope } from "@t3tools/contracts/threadUsageWatch";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as UsageWatchService from "../../../usage/UsageWatchService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const DEFAULT_USAGE_THRESHOLDS = [80, 95];

const LimitWindow = Schema.Struct({
  label: Schema.String,
  kind: ServerProviderUsageWindow.fields.kind,
  usedPercent: Schema.Number,
  resetsAt: Schema.optional(Schema.String),
  otherModels: Schema.optional(Schema.Literal(true)).annotate({
    description: "Does not limit this thread's model.",
  }),
});

const LimitAccount = Schema.Struct({
  id: Schema.String,
  provider: Schema.String,
  label: Schema.String,
  plan: Schema.optional(Schema.String),
  current: Schema.optional(Schema.Literal(true)).annotate({
    description: "Serves this thread's model.",
  }),
  windows: Schema.Array(LimitWindow),
  checkedAt: Schema.String,
  resetCredits: Schema.optional(Schema.Number),
  models: Schema.optional(Schema.Array(Schema.String)),
  notice: Schema.optional(Schema.String),
});

const Headroom = Schema.Struct({
  instanceId: ProviderInstanceId,
  models: Schema.Array(Schema.String),
  moreModels: Schema.optional(Schema.Number),
  account: Schema.String,
  window: Schema.String,
  usedPercent: Schema.Number,
  resetsAt: Schema.optional(Schema.String),
});

const WatchState = Schema.Struct({
  since: Schema.String,
  thresholds: Schema.Array(Schema.Number),
  scope: UsageWatchScope,
  accounts: Schema.optional(Schema.Array(Schema.String)),
  notifyOnReset: Schema.Boolean,
  wakeIdle: Schema.Boolean,
});

export const UsageLimitsResult = Schema.Struct({
  model: Schema.optional(Schema.Struct({ instanceId: ProviderInstanceId, model: Schema.String })),
  accounts: Schema.optional(Schema.Array(LimitAccount)),
  headroom: Schema.optional(Schema.Array(Headroom)).annotate({
    description: "Models to switch to, each with the window that stops it first. Least used first.",
  }),
  watching: Schema.optional(Schema.NullOr(WatchState)),
  alreadyPast: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: "Windows past a threshold now. They send no notice until the next threshold.",
  }),
  wasWatching: Schema.optional(Schema.Boolean),
  lastNotice: Schema.optional(
    Schema.NullOr(
      Schema.Struct({ at: Schema.String, text: Schema.String, delivery: UsageWatchDelivery }),
    ),
  ),
});
export type UsageLimitsResult = typeof UsageLimitsResult.Type;

export const UsageToolkit = Toolkit.make(
  Tool.make("usage_limits", {
    description:
      "Usage limits for your model, and models with headroom. `watch` sends this thread one notice when a window passes a threshold or resets, so you can switch model in time. It covers only the account your model runs on, unless you name others.",
    parameters: Schema.Struct({
      action: Schema.Literals(["read", "watch", "unwatch", "status"]),
      thresholds: Schema.optional(
        Schema.Array(Schema.Number.check(Schema.isBetween({ minimum: 1, maximum: 100 }))).check(
          Schema.isMinLength(1),
          Schema.isMaxLength(5),
        ),
      ).annotate({ description: "Percent used. Default: [80, 95]." }),
      scope: Schema.optional(UsageWatchScope).annotate({
        description: "Default: thread-model, which follows model changes.",
      }),
      accounts: Schema.optional(
        Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
      ).annotate({
        description:
          "Other accounts to watch too: an account's `id` from read, or a `provider` for all of its accounts.",
      }),
      notifyOnReset: Schema.optional(Schema.Boolean).annotate({ description: "Default: true." }),
      wakeIdle: Schema.optional(Schema.Boolean).annotate({
        description: "Start a turn when idle. Default: false, the notice waits for your next turn.",
      }),
    }),
    success: UsageLimitsResult,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagementService.ThreadManagementService,
      UsageWatchService.UsageWatchService,
    ],
  })
    .annotate(Tool.Title, "Usage limits")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);
