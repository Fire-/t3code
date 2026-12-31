import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ThreadIdentity from "@t3tools/provider-core/server/threadIdentity";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { withInitialIdentity } from "./threadIdentityMcp.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";

const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:test"),
  requestNamespace: "client:test",
  thread: undefined,
  client: {
    sessionId: "test",
    label: "Test",
    access: "full-access",
    linked: false,
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for identity commands"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerOrchestrator = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "thread-identity-mcp" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);
// The service builds its own ThreadCommandExecutor.layer; providing the same layer value here
// lets the memoized build hand the test that same executor, so the test can hold the real lock.
const layerIdentityService = ThreadMetadataMcpService.layer.pipe(
  Layer.provide(NodeCrypto.layer),
  Layer.provideMerge(ThreadCommandExecutor.layer),
  Layer.provide(
    ThreadManagementService.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    ),
  ),
  Layer.provideMerge(layerOrchestrator),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-identity-lock-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

it.live("reads thread identity without waiting on the thread command lock", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:no-lock-on-get");
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:identity"),
      title: "Identity",
      modelSelection: { instanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* ThreadIdentity.set(stateDir, threadId, { name: "Lark" });

    const lockHeld = yield* Deferred.make<void>();
    const releaseLock = yield* Deferred.make<void>();
    const holder = yield* Effect.forkChild(
      executor.withLock(
        threadId,
        Deferred.succeed(lockHeld, undefined).pipe(Effect.andThen(Deferred.await(releaseLock))),
      ),
    );
    yield* Deferred.await(lockHeld);

    // A write must queue behind the held lock, which shows the test holds the service's lock.
    const setFiber = yield* Effect.forkChild(
      service.identity(scope, { threadId, action: "set", name: "Wren" }),
    );
    const blockedSet = yield* Fiber.join(setFiber).pipe(Effect.timeoutOption("200 millis"));
    assert.isTrue(Option.isNone(blockedSet), "set should wait for the thread command lock");

    const got = yield* service
      .identity(scope, { threadId, action: "get" })
      .pipe(Effect.timeoutOption("200 millis"));
    yield* Deferred.succeed(releaseLock, undefined);
    yield* Fiber.await(holder);
    yield* Fiber.await(setFiber);

    if (Option.isNone(got)) {
      assert.fail("expected get to finish without waiting for set lock");
    }
    assert.deepEqual(got.value, { threadId, identity: { name: "Lark" } });
    assert.deepEqual(yield* ThreadIdentity.get(stateDir, threadId), { name: "Wren" });
  }).pipe(Effect.provide(layerIdentityService), Effect.scoped),
);

it.effect(
  "removes the initial identity when launch fails before the thread exists so a retry without identity gets none",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:failed-launch-cleanup");
      const created = yield* Ref.make(false);

      const { stateDir } = yield* ServerConfig.ServerConfig;
      const firstAttempt = yield* Effect.flip(
        withInitialIdentity(
          threadId,
          { name: "Lark", note: "Transient" },
          Ref.get(created),
          Effect.fail("launch-failed" as const),
        ),
      );
      assert.strictEqual(firstAttempt, "launch-failed");
      assert.isUndefined(yield* ThreadIdentity.get(stateDir, threadId));

      // Retry with the same derived threadId and no identity must not inherit the failed attempt's identity.
      const retried = yield* withInitialIdentity(
        threadId,
        undefined,
        Ref.get(created),
        Ref.set(created, true).pipe(Effect.as("ok" as const)),
      );
      assert.strictEqual(retried, "ok");
      assert.isUndefined(yield* ThreadIdentity.get(stateDir, threadId));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-identity-cleanup-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect("keeps the initial identity when launch fails after the thread was already created", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:post-create-failure");
    const created = yield* Ref.make(false);

    const { stateDir } = yield* ServerConfig.ServerConfig;
    const result = yield* Effect.flip(
      withInitialIdentity(
        threadId,
        { name: "Lark" },
        Ref.get(created),
        Ref.set(created, true).pipe(Effect.andThen(Effect.fail("post-create-error" as const))),
      ),
    );
    assert.strictEqual(result, "post-create-error");
    assert.deepEqual(yield* ThreadIdentity.get(stateDir, threadId), { name: "Lark" });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-identity-keep-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
