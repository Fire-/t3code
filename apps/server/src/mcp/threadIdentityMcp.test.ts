import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as ThreadIdentity from "@t3tools/provider-core/server/threadIdentity";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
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

it.live("reads thread identity without waiting on the thread command lock", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:no-lock-on-get");
    const shell = liveThreadShell(threadId);
    const setEntered = yield* Deferred.make<void>();
    const releaseSet = yield* Deferred.make<void>();
    const reads = yield* Ref.make(0);

    const layer = ThreadMetadataMcpService.layer.pipe(
      Layer.provide(NodeCrypto.layer),
      Layer.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () =>
            Effect.gen(function* () {
              const count = yield* Ref.updateAndGet(reads, (n) => n + 1);
              if (count === 1) {
                yield* Deferred.succeed(setEntered, undefined);
                yield* Deferred.await(releaseSet);
              }
              return shell;
            }),
        }),
      ),
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-identity-lock-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
      yield* ThreadIdentity.set(stateDir, threadId, { name: "Lark" });

      const setFiber = yield* Effect.forkChild(
        service.identity(scope, { threadId, action: "set", name: "Wren" }),
      );
      yield* Deferred.await(setEntered);

      const got = yield* service
        .identity(scope, { threadId, action: "get" })
        .pipe(Effect.timeoutOption("200 millis"));
      yield* Deferred.succeed(releaseSet, undefined);
      yield* Fiber.await(setFiber);

      if (Option.isNone(got)) {
        assert.fail("expected get to finish without waiting for set lock");
      }
      assert.deepEqual(got.value, { threadId, identity: { name: "Lark" } });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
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
