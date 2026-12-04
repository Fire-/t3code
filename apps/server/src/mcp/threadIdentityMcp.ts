import {
  OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ThreadId,
} from "@t3tools/contracts";
import * as ThreadIdentity from "@t3tools/provider-core/server/threadIdentity";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

export const InitialIdentity = Schema.optional(
  ThreadIdentity.ThreadIdentity.annotate({
    description: "Optional name and note for the agent in this thread, separate from its title.",
  }),
);

export const DelegateTaskInput = Schema.Struct({
  ...OrchestratorMcpDelegateTaskInput.fields,
  identity: InitialIdentity,
});
export type DelegateTaskInput = typeof DelegateTaskInput.Type;

export const IdentityInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  threadId: Schema.optional(ThreadId),
  action: Schema.Literals(["get", "set", "clear"]),
  name: Schema.optional(ThreadIdentity.ThreadIdentity.fields.name),
  note: ThreadIdentity.ThreadIdentity.fields.note,
}).check(
  Schema.makeFilter((input) =>
    (
      input.action === "set"
        ? input.name !== undefined
        : input.name === undefined && input.note === undefined
    )
      ? true
      : "set requires name and accepts note; get and clear do not accept name or note.",
  ),
);
export type IdentityInput = typeof IdentityInput.Type;

export const IdentityResult = Schema.Struct({
  threadId: ThreadId,
  identity: Schema.NullOr(ThreadIdentity.ThreadIdentity),
});
export type IdentityResult = typeof IdentityResult.Type;

export const identityStoreFailure = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "Unable to access the thread identity store.",
  });

const setInitialIdentity = Effect.fn("ThreadIdentity.setInitialIdentity")(function* (
  threadId: ThreadId,
  identity: ThreadIdentity.ThreadIdentity,
) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  yield* ThreadIdentity.set(stateDir, threadId, identity).pipe(
    Effect.mapError(identityStoreFailure),
  );
});

const launches = Effect.runSync(KeyedLock.make<ThreadId>());

export const withInitialIdentity = <A, E, R, E2, R2>(
  threadId: ThreadId,
  identity: ThreadIdentity.ThreadIdentity | undefined,
  alreadyLaunched: Effect.Effect<boolean, E2, R2>,
  launch: Effect.Effect<A, E, R>,
) =>
  launches.withLock(
    threadId,
    Effect.gen(function* () {
      // A retry can pass preflight while the first launch is still on its way to commit.
      const wrote = identity !== undefined && !(yield* alreadyLaunched);
      if (!wrote) return yield* launch;
      yield* setInitialIdentity(threadId, identity);
      const { stateDir } = yield* ServerConfig.ServerConfig;
      return yield* launch.pipe(
        Effect.onExit((exit) => {
          if (Exit.isSuccess(exit)) return Effect.void;
          return alreadyLaunched.pipe(
            Effect.orElseSucceed(() => true),
            Effect.flatMap((launched) =>
              launched
                ? Effect.void
                : ThreadIdentity.clear(stateDir, threadId).pipe(
                    Effect.catch((error) =>
                      Effect.logWarning(
                        "Failed to clear initial thread identity after launch failure",
                        { threadId, error: String(error) },
                      ),
                    ),
                  ),
            ),
          );
        }),
      );
    }),
  );
