import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ThreadUsageWatch } from "@t3tools/contracts/threadUsageWatch";
import type { AgentLimitAccount, ModelHeadroom } from "@t3tools/shared/agentUsageLimits";
import * as Effect from "effect/Effect";

import * as UsageWatchService from "../../../usage/UsageWatchService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DEFAULT_USAGE_THRESHOLDS, type UsageLimitsResult, UsageToolkit } from "./tools.ts";

const LISTED_HEADROOM = 8;
const LISTED_MODELS = 6;

const accountView = (
  account: AgentLimitAccount,
): NonNullable<UsageLimitsResult["accounts"]>[number] => ({
  id: account.key,
  provider: account.driver,
  label: account.label,
  ...(account.plan === undefined ? {} : { plan: account.plan }),
  ...(account.current ? { current: true as const } : {}),
  windows: account.windows.map(({ window, limitsThread }) => ({
    label: window.label,
    kind: window.kind,
    usedPercent: window.usedPercent,
    ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
    ...(account.current && !limitsThread ? { otherModels: true as const } : {}),
  })),
  checkedAt: account.checkedAt,
  ...(account.resetCredits === undefined ? {} : { resetCredits: account.resetCredits }),
  ...(account.models === undefined ? {} : { models: account.models }),
  ...(account.notice === null ? {} : { notice: account.notice }),
});

const headroomView = ({ instanceId, models, account, window }: ModelHeadroom) => ({
  instanceId,
  models: models.slice(0, LISTED_MODELS),
  ...(models.length > LISTED_MODELS ? { moreModels: models.length - LISTED_MODELS } : {}),
  account,
  window: window.label,
  usedPercent: window.usedPercent,
  ...(window.resetsAt === undefined ? {} : { resetsAt: window.resetsAt }),
});

const watchView = (watch: ThreadUsageWatch) => ({
  since: watch.startedAt,
  thresholds: watch.thresholds,
  scope: watch.scope,
  ...(watch.accounts === undefined ? {} : { accounts: watch.accounts }),
  notifyOnReset: watch.notifyOnReset,
  wakeIdle: watch.wakeIdle,
});

export const layer = McpToolAccess.toLayer(UsageToolkit, {
  usage_limits: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const { threadId } = (yield* McpInvocationContext.requireThreadScope(scope, "This tool"))
        .thread;
      const usage = yield* UsageWatchService.UsageWatchService;
      switch (input.action) {
        case "read": {
          const { thread, accounts, headroom } = yield* usage.read(threadId);
          return {
            model: {
              instanceId: thread.modelSelection.instanceId,
              model: thread.modelSelection.model,
            },
            accounts: accounts.map(accountView),
            headroom: headroom.slice(0, LISTED_HEADROOM).map(headroomView),
          };
        }
        case "watch": {
          const { watch, past } = yield* usage.watch(threadId, {
            thresholds: [...new Set(input.thresholds ?? DEFAULT_USAGE_THRESHOLDS)].toSorted(
              (left, right) => left - right,
            ),
            scope: input.scope ?? "thread-model",
            ...(input.accounts === undefined ? {} : { accounts: [...new Set(input.accounts)] }),
            notifyOnReset: input.notifyOnReset ?? true,
            wakeIdle: input.wakeIdle ?? false,
          });
          return { watching: watchView(watch), ...(past.length > 0 ? { alreadyPast: past } : {}) };
        }
        case "unwatch":
          return { watching: null, wasWatching: yield* usage.unwatch(threadId) };
        case "status": {
          const watch = yield* usage.status(threadId);
          return {
            watching: watch === null ? null : watchView(watch),
            lastNotice: watch?.lastNotice ?? null,
          };
        }
      }
    }).pipe(
      Effect.catchTags({
        UnknownUsageAccountError: (error) =>
          Effect.fail(
            new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
          ),
        UsageWatchFailedError: (error) =>
          Effect.fail(
            new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
      }),
    ),
  ),
});
