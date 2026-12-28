import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  adapterFromSavedBlock,
  ensure,
  layerTest,
  openRuntime,
  requestsOf,
  resume,
  runTurn,
} from "./adapterHarness.testkit.ts";
import { FAKE_DROID_DEFAULT_SETTINGS, makeFakeDroid, type FakeDroid } from "./fakeDroid.testkit.ts";

const SUBAGENT_TOOL_IDS = ["task-cli", "task-output-cli", "task-stop-cli"];

const initializeParams = (fake: FakeDroid) =>
  requestsOf(fake, "droid.initialize_session")[0]?.params;

/** Every `disabledToolIds` the adapter sent, in order, from any session-settings request. */
const sentDisabledToolIds = (fake: FakeDroid) =>
  ["droid.initialize_session", "droid.load_session", "droid.update_session_settings"].flatMap(
    (method) =>
      requestsOf(fake, method).flatMap((request) =>
        request.params["disabledToolIds"] === undefined ? [] : [request.params["disabledToolIds"]],
      ),
  );

const stored = (settings: Record<string, unknown>) => ({
  "stored-session": {
    settings: { ...FAKE_DROID_DEFAULT_SETTINGS, ...settings },
    messages: [],
  },
});

describe("DroidAdapterV2 built-in subagent tools", () => {
  it.effect(
    "a new session from the saved default settings has Task, TaskOutput and TaskStop disabled",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeDroid();
        const adapter = yield* adapterFromSavedBlock(fake);
        const opened = yield* openRuntime(fake, { adapter });
        yield* ensure(opened);

        assert.deepStrictEqual(initializeParams(fake)?.["disabledToolIds"], SUBAGENT_TOOL_IDS);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("with the setting off, no session gets disabledToolIds, new or resumed", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDroid({ sessions: stored({}) });
      const opened = yield* openRuntime(fake, { hideBuiltInSubagents: false });
      yield* ensure(opened);
      const thread = yield* resume(opened, "stored-session");
      yield* runTurn(opened, fake, thread);

      assert.isUndefined(initializeParams(fake)?.["disabledToolIds"]);
      assert.deepStrictEqual(sentDisabledToolIds(fake), []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a resumed session keeps the ids it already disables and adds the subagent tools", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDroid({
        sessions: stored({ disabledToolIds: ["ask-user", "task-cli"] }),
      });
      const opened = yield* openRuntime(fake, { hideBuiltInSubagents: true });
      const thread = yield* resume(opened, "stored-session");
      yield* runTurn(opened, fake, thread);

      assert.deepStrictEqual(sentDisabledToolIds(fake), [
        ["ask-user", "task-cli", "task-output-cli", "task-stop-cli"],
      ]);
      assert.deepStrictEqual(fake.sessions.get("stored-session")?.settings["disabledToolIds"], [
        "ask-user",
        "task-cli",
        "task-output-cli",
        "task-stop-cli",
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("a resumed session that already disables them is sent no disabledToolIds", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDroid({
        sessions: stored({ disabledToolIds: [...SUBAGENT_TOOL_IDS, "ask-user"] }),
      });
      const opened = yield* openRuntime(fake, { hideBuiltInSubagents: true });
      const thread = yield* resume(opened, "stored-session");
      yield* runTurn(opened, fake, thread);

      assert.deepStrictEqual(sentDisabledToolIds(fake), []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
