import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as BackgroundJobs from "../../../backgroundJobs/BackgroundJobs.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as JobsHandlers from "./handlers.ts";
import { JobsToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:jobs");
const threadId = ThreadId.make("thread:jobs");

const makeClient = Effect.fn(function* (modes: {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
}) {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({ name: "mcp-jobs" });
  const layerThread = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
      ThreadManagementService.ThreadManagementService.of({
        ...real,
        getThreadShell: () =>
          Effect.succeed({ ...liveThreadShell(threadId, modes), worktreePath: process.cwd() }),
      }),
    ),
  ).pipe(Layer.provide(layerBase));
  const context = yield* Layer.build(
    McpToolAccess.HandlersLayer.layer(JobsHandlers.layer).pipe(
      Layer.provideMerge(
        Layer.merge(BackgroundJobs.layer.pipe(Layer.provide(layerBase)), layerThread),
      ),
      Layer.provideMerge(
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:jobs",
          thread: {
            threadId,
            providerSessionId: "provider:jobs",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
      ),
      Layer.provideMerge(layerBase),
    ),
  );
  const start = Effect.fn(function* (
    command: string,
    client: Partial<McpSchema.McpRequestContext["Service"]>,
  ) {
    const request = yield* Ref.make<McpSchema.InputRequired | undefined>(undefined);
    yield* Effect.flatMap(JobsToolkit, (toolkit) =>
      toolkit
        .handle("t3_job_start", { title: "Job", command })
        .pipe(Stream.unwrap, Stream.runDrain),
    ).pipe(
      Effect.provide(context),
      Effect.provideService(McpClientInput.McpClientInput, { request }),
      Effect.provideService(McpSchema.McpRequestContext, {
        clientId: 1,
        protocolVersion: "2026-07-28",
        clientCapabilities: {},
        ...client,
      }),
    );
    return (yield* Ref.get(request))?.requestState;
  });
  const started = Effect.flatMap(BackgroundJobs.BackgroundJobs, (jobs) => jobs.list(threadId)).pipe(
    Effect.map((jobs) => jobs.map((job) => job.command)),
    Effect.provide(context),
  );
  return { start, started };
});

const canAsk = { clientCapabilities: { elicitation: { form: {} } } };
const accept = (requestState: string | undefined) => ({
  ...canAsk,
  requestState,
  inputResponses: { "background-job": { action: "accept" as const } },
});

it.effect.each([
  { runtimeMode: "approval-required" },
  { runtimeMode: "auto-accept-edits" },
  { runtimeMode: "full-access", interactionMode: "plan" },
] as const)("a job below full access needs a person's yes for that very command: %o", (modes) =>
  Effect.gen(function* () {
    const client = yield* makeClient(modes);
    yield* client.start("true", {});
    const state = yield* client.start("true", canAsk);
    assert.isDefined(state);
    assert.isDefined(yield* client.start("false", accept(state)));
    assert.deepEqual(yield* client.started, []);

    yield* client.start("true", accept(state));
    assert.deepEqual(yield* client.started, ["true"]);
  }).pipe(Effect.scoped),
);

it.effect("a job with full access starts without asking", () =>
  Effect.gen(function* () {
    const client = yield* makeClient({ runtimeMode: "full-access" });
    yield* client.start("true", {});
    assert.deepEqual(yield* client.started, ["true"]);
  }).pipe(Effect.scoped),
);
