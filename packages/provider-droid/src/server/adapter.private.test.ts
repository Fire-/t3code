import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import {
  ensure,
  issueT3Mcp,
  layerTest,
  makeProviderThread,
  MODEL,
  openRuntime,
  providerThreadUpdates,
  runTurn,
  THREAD_ID,
} from "./adapterHarness.testkit.ts";
import { FAKE_DROID_DEFAULT_SETTINGS, makeFakeDroid, type FakeDroid } from "./fakeDroid.testkit.ts";
import { DROID_PRIVATE_RUN_FLAGS } from "./rpc.ts";

const LOCAL_MODEL = "custom:Inkling-2-Mini-(local)-0";
const PRIVATE_MODELS = { [LOCAL_MODEL]: true };

/** The fake's spawner, recording each Droid launch's arguments in order. */
const recordLaunches = (fake: FakeDroid) => {
  const launches: Array<ReadonlyArray<string>> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected pipeline");
    launches.push(command.args.filter((arg) => typeof arg === "string"));
    return fake.spawner.spawn(command);
  });
  return { spawner, launches };
};

const privateRun = (args: ReadonlyArray<string> | undefined) =>
  DROID_PRIVATE_RUN_FLAGS.every((flag) => args?.includes(flag) === true);
const noPrivacyFlags = (args: ReadonlyArray<string> | undefined) =>
  args !== undefined && DROID_PRIVATE_RUN_FLAGS.every((flag) => !args.includes(flag));

const userMessagesTo = (fake: FakeDroid, index: number) => {
  const methods = fake.processes().at(index)?.methods() ?? [];
  return methods.filter((method) => method === "droid.add_user_message").length;
};

describe("DroidAdapterV2 private models", () => {
  it.effect("a thread on a private model starts Droid with both privacy flags", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDroid();
      const { spawner, launches } = recordLaunches(fake);
      const opened = yield* openRuntime(fake, {
        spawner,
        privateModels: PRIVATE_MODELS,
        openModel: LOCAL_MODEL,
      });
      const thread = yield* ensure(opened, { model: LOCAL_MODEL });
      yield* runTurn(opened, fake, thread, { model: LOCAL_MODEL });

      assert.strictEqual(launches.length, 1);
      assert.isTrue(privateRun(launches[0]));
      assert.strictEqual(providerThreadUpdates(opened.all).at(-1)?.isPrivate, true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a restart for T3's tools keeps both privacy flags", () =>
    Effect.gen(function* () {
      yield* issueT3Mcp(
        THREAD_ID,
        "test-token",
        Effect.sync(() => ({})),
      );
      const fake = yield* makeFakeDroid();
      const { spawner, launches } = recordLaunches(fake);
      const opened = yield* openRuntime(fake, {
        spawner,
        privateModels: PRIVATE_MODELS,
        openModel: LOCAL_MODEL,
      });
      const thread = yield* ensure(opened, { model: LOCAL_MODEL });
      yield* TestClock.adjust("1 minute");
      yield* runTurn(opened, fake, thread, { model: LOCAL_MODEL });

      assert.strictEqual(launches.length, 2);
      assert.isTrue(privateRun(launches[1]));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a thread that never runs a private model starts Droid without them", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDroid();
      const { spawner, launches } = recordLaunches(fake);
      // An explicit off wins, and another model's choice does not leak into this thread.
      const opened = yield* openRuntime(fake, {
        spawner,
        privateModels: { ...PRIVATE_MODELS, [MODEL]: false },
      });
      const thread = yield* ensure(opened);
      yield* runTurn(opened, fake, thread);
      yield* runTurn(opened, fake, thread, { runOrdinal: 2 });

      assert.strictEqual(launches.length, 1);
      assert.isTrue(noPrivacyFlags(launches[0]));
      assert.isTrue(providerThreadUpdates(opened.all).every((update) => !update.isPrivate));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("the flags stay after a private thread switches to a model that is not private", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDroid();
      const { spawner, launches } = recordLaunches(fake);
      const opened = yield* openRuntime(fake, { spawner, privateModels: PRIVATE_MODELS });
      const thread = yield* ensure(opened);
      yield* runTurn(opened, fake, thread);
      assert.strictEqual(launches.length, 1);
      assert.isTrue(noPrivacyFlags(launches[0]));

      // The first private turn moves the session to a new process before its message is sent.
      yield* runTurn(opened, fake, thread, { runOrdinal: 2, model: LOCAL_MODEL });
      assert.strictEqual(launches.length, 2);
      assert.isTrue(privateRun(launches[1]));
      assert.strictEqual(
        userMessagesTo(fake, 0),
        1,
        "the private message never reaches the first process",
      );
      assert.deepStrictEqual(fake.processes()[1]?.methods().slice(0, 1), ["droid.load_session"]);

      // The orchestrator's copy of the thread lacks the mark; the thread still runs private.
      yield* runTurn(opened, fake, thread, { runOrdinal: 3 });
      assert.strictEqual(launches.length, 2);
      assert.strictEqual(userMessagesTo(fake, 1), 2);
      assert.strictEqual(providerThreadUpdates(opened.all).at(-1)?.isPrivate, true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a private thread keeps the flags after a restart, on any model", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDroid();
      const before = recordLaunches(fake);
      const sessionScope = yield* Scope.make();
      const opened = yield* openRuntime(fake, {
        spawner: before.spawner,
        privateModels: PRIVATE_MODELS,
        sessionScope,
      });
      const thread = yield* ensure(opened, { model: LOCAL_MODEL });
      yield* runTurn(opened, fake, thread, { model: LOCAL_MODEL });
      yield* Scope.close(sessionScope, Exit.void);

      // A new adapter with no Private choices, as after the user turned the switch off.
      const after = recordLaunches(fake);
      const reopened = yield* openRuntime(fake, { spawner: after.spawner });
      assert.isTrue(privateRun(after.launches[0]));
      const resumed = yield* reopened.runtime.resumeThread({ providerThread: thread });
      assert.strictEqual(resumed.isPrivate, true);
      yield* runTurn(reopened, fake, resumed, { runOrdinal: 2 });
      assert.strictEqual(after.launches.length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a fork of a private thread loads its source only in a process with the flags", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDroid({
        sessions: { "source-session": { settings: FAKE_DROID_DEFAULT_SETTINGS, messages: [] } },
      });
      const { spawner, launches } = recordLaunches(fake);
      const opened = yield* openRuntime(fake, { spawner });
      const source = { ...(yield* makeProviderThread("source-session")), isPrivate: true as const };

      const forked = yield* opened.runtime.forkThread({
        sourceProviderThread: source,
        targetThreadId: ThreadId.make("thread-droid-private-fork"),
      });

      assert.strictEqual(launches.length, 2);
      assert.isTrue(noPrivacyFlags(launches[0]));
      assert.isTrue(privateRun(launches[1]));
      assert.notInclude(fake.processes()[0]?.methods() ?? [], "droid.load_session");
      assert.strictEqual(forked.isPrivate, true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
