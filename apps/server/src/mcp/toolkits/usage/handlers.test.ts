import { expect, it } from "@effect/vitest";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type * as Tool from "effect/ai/Tool";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../../../usage/UsageLimitSources.ts";
import * as UsageWatchService from "../../../usage/UsageWatchService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as UsageHandlers from "./handlers.ts";
import { UsageToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread-usage-tool");
const codex = ProviderInstanceId.make("codex");

const provider: ServerProvider = {
  instanceId: codex,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", label: "Pro", email: "fire@example.com" },
  checkedAt: "1970-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt: "1970-01-01T00:00:00.000Z",
    credentialFingerprint: "secret-fingerprint",
    windows: [
      {
        id: "primary",
        kind: "session",
        label: "Session",
        usedPercent: 85,
        resetsAt: "1970-01-01T05:00:00.000Z",
      },
    ],
  },
};

const layerRegistry = Layer.effect(
  ProviderRegistry.ProviderRegistry,
  Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
    ProviderRegistry.ProviderRegistry.of({ ...empty, getProviders: Effect.succeed([provider]) }),
  ),
).pipe(Layer.provide(ProviderRegistry.layerEmpty));

const layerThreads = Layer.effect(
  ThreadManagement.ThreadManagementService,
  Effect.map(ThreadManagement.ThreadManagementService, (real) =>
    ThreadManagement.ThreadManagementService.of({
      ...real,
      getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
    }),
  ),
);

const layerTest = Layer.mergeAll(UsageWatchService.layer, layerThreads).pipe(
  Layer.provide(Layer.merge(layerRegistry, UsageLimitSources.layerEmpty)),
  Layer.provideMerge(
    McpToolkitSupport.makeMcpTestBaseLayer({ prefix: "t3-mcp-usage-", name: "mcp-usage" }),
  ),
);

it.layer(layerTest)("usage_limits", (it) => {
  it.effect("reads the caller's limits, then watches, reports and stops watching", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("usage-tool-create"),
        threadId,
        projectId: ProjectId.make("usage-tool-project"),
        title: "Usage",
        modelSelection: { instanceId: codex, model: "gpt-6.1-sol" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const toolkit = yield* UsageToolkit.pipe(
        Effect.provide(McpToolAccess.HandlersLayer.layer(UsageHandlers.layer)),
      );
      const call = (params: Parameters<typeof toolkit.handle<"usage_limits">>[1]) =>
        toolkit.handle("usage_limits", params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map(
            (chunk) =>
              chunk.at(-1)!.result as Tool.Success<(typeof UsageToolkit.tools)["usage_limits"]>,
          ),
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("environment-1"),
            requestNamespace: "provider-session-1",
            thread: {
              threadId,
              providerSessionId: "provider-session-1",
              providerInstanceId: codex,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          } satisfies McpInvocationContext.McpInvocationScope),
        );

      expect(yield* call({ action: "read" })).toEqual({
        model: { instanceId: "codex", model: "gpt-6.1-sol" },
        accounts: [
          {
            id: expect.stringMatching(/^[0-9a-f]{24}$/),
            provider: "codex",
            label: "Codex",
            plan: "Pro",
            current: true,
            windows: [
              {
                label: "Session",
                kind: "session",
                usedPercent: 85,
                resetsAt: "1970-01-01T05:00:00.000Z",
              },
            ],
            checkedAt: "1970-01-01T00:00:00.000Z",
          },
        ],
        headroom: [],
      });

      const started = yield* call({ action: "watch", thresholds: [90, 50, 90] });
      expect(started.watching).toMatchObject({
        thresholds: [50, 90],
        scope: "thread-model",
        notifyOnReset: true,
        wakeIdle: false,
      });
      // Already over 50: said here, so no notice follows for it.
      expect(started.alreadyPast).toMatchObject([
        expect.stringMatching(/^Usage: Codex \(Pro\), Session window 85% used, resets /),
      ]);
      expect(yield* call({ action: "watch" })).toMatchObject({
        watching: { thresholds: [80, 95] },
      });
      expect(yield* call({ action: "status" })).toMatchObject({
        watching: { thresholds: [80, 95] },
        lastNotice: null,
      });
      const id = (yield* call({ action: "read" })).accounts![0]!.id;
      expect(yield* call({ action: "watch", accounts: [id, "codex", id] })).toMatchObject({
        watching: { scope: "thread-model", accounts: [id, "codex"] },
      });
      expect(yield* call({ action: "watch", accounts: ["Claude"] })).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining('"Claude"'),
      });
      // A refused watch leaves the one before in place.
      expect(yield* call({ action: "status" })).toMatchObject({
        watching: { accounts: [id, "codex"] },
      });
      expect(yield* call({ action: "unwatch" })).toEqual({ watching: null, wasWatching: true });
      expect(yield* call({ action: "status" })).toEqual({ watching: null, lastNotice: null });
    }),
  );
});
