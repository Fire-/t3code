import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as MemorySnapshots from "./MemorySnapshots.ts";

/** Adds the thread's frozen memory block to another runtime policy, for adapters to send. */
export const layer = Layer.effect(
  RuntimePolicy.RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicy.RuntimePolicyV2;
    const snapshots = yield* MemorySnapshots.MemorySnapshots;
    return RuntimePolicy.RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithMemory")(function* (input) {
        const policy = yield* base.resolve(input);
        // Such a call only looks up a folder, and must not decide a thread's memory before it runs.
        if (input.includeWorkspace === false) return policy;
        const memory = yield* snapshots.forThread(input.thread);
        return memory === undefined ? policy : { ...policy, memory };
      }),
    });
  }),
);
