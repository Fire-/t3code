// @effect-diagnostics nodeBuiltinImport:off - take a synchronous disk snapshot inside the fake RPC receiver.
import * as NodeFS from "node:fs";
import { assert, it } from "@effect/vitest";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ThreadIdentity from "@t3tools/provider-core/server/threadIdentity";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  asRecord,
  ensure,
  isTerminal,
  layerTest,
  openRuntime,
  requestsOf,
  resume,
  runTurn,
  sessionStatuses,
  THREAD_ID,
} from "./adapterHarness.testkit.ts";
import { FAKE_DROID_DEFAULT_SETTINGS, makeFakeDroid } from "./fakeDroid.testkit.ts";

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const alpha =
  "<thread_identity>Your name in this thread is Lark. Named together.</thread_identity>";
const beta = "<thread_identity>Your name in this thread is Wren.</thread_identity>";
const original =
  '{ "autonomyLevel": "off", "custom": {"keep": 42}, "systemPrompt": {"type":"preset","preset":"droid","append":"original","keep":true}}\n';
const storedId = "imported-session";

const seedSessionFiles = Effect.fnUntraced(function* (sessionId: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* fs.makeTempDirectoryScoped();
  const directory = path.join(homeDirectory, ".factory", "sessions", "-private-work-checkout");
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFileString(path.join(directory, `${sessionId}.jsonl`), "{}\n");
  const settingsPath = path.join(directory, `${sessionId}.settings.json`);
  yield* fs.writeFileString(settingsPath, original);
  return { directory, homeDirectory, settingsPath };
});

const appendOf = (settings: unknown) =>
  String(asRecord(asRecord(settings)["systemPrompt"])["append"]);

it.effect("appends a name and note only to the new session's own system prompt", () =>
  Effect.gen(function* () {
    const { stateDir } = (yield* ProviderHost.ProviderHost).paths;
    const fake = yield* makeFakeDroid();
    const opened = yield* openRuntime(fake);
    yield* ensure(opened);
    const without = appendOf(requestsOf(fake, "droid.initialize_session")[0]!.params);
    assert.notInclude(without, "<thread_identity>");

    yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Lark", note: "Named together." });
    yield* ensure(opened);
    assert.equal(
      appendOf(requestsOf(fake, "droid.initialize_session")[1]!.params),
      `${without}\n\n${alpha}`,
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("updates only the system prompt in stored settings before a cold load", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { stateDir } = (yield* ProviderHost.ProviderHost).paths;
    const { directory, homeDirectory, settingsPath } = yield* seedSessionFiles(storedId);
    const beforeLoad: Array<string> = [];
    const fake = yield* makeFakeDroid({
      sessions: { [storedId]: { settings: FAKE_DROID_DEFAULT_SETTINGS, messages: [] } },
      overrides: {
        "droid.load_session": () => {
          beforeLoad.push(NodeFS.readFileSync(settingsPath, "utf8"));
          return undefined;
        },
      },
    });
    yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Lark", note: "Named together." });
    const opened = yield* openRuntime(fake, { homeDirectory });
    yield* resume(opened, storedId);

    assert.lengthOf(beforeLoad, 1);
    const written = decodeJson(beforeLoad[0]!);
    const append = appendOf(written);
    assert.equal(append, `original\n\n${alpha}`);
    assert.deepEqual(written, {
      autonomyLevel: "off",
      custom: { keep: 42 },
      systemPrompt: { type: "preset", preset: "droid", append, keep: true },
    });
    assert.equal(yield* fs.readFileString(`${settingsPath}.bak-identity`), original);
    assert.sameMembers(yield* fs.readDirectory(directory), [
      `${storedId}.jsonl`,
      `${storedId}.settings.json`,
      `${storedId}.settings.json.bak-identity`,
    ]);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect(
  "restarts only on identity changes, reloading the same session before sending the turn",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = (yield* ProviderHost.ProviderHost).paths;
      const { homeDirectory, settingsPath } = yield* seedSessionFiles(storedId);
      const loaded: Array<{ settings: string; oldProcessAlive: boolean }> = [];
      const closing: Array<string> = [];
      const fake = yield* makeFakeDroid({
        sessions: { [storedId]: { settings: FAKE_DROID_DEFAULT_SETTINGS, messages: [] } },
        overrides: {
          "droid.close_session": () => {
            closing.push(NodeFS.readFileSync(settingsPath, "utf8"));
            return undefined;
          },
          "droid.load_session": () => {
            loaded.push({
              settings: NodeFS.readFileSync(settingsPath, "utf8"),
              oldProcessAlive: fake.processes().at(-2)?.isAlive() ?? false,
            });
            return undefined;
          },
        },
      });
      yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Lark", note: "Named together." });
      const opened = yield* openRuntime(fake, { homeDirectory });
      const thread = yield* resume(opened, storedId);
      const first = fake.current();
      yield* runTurn(opened, fake, thread, { runOrdinal: 1 });
      assert.lengthOf(fake.processes(), 1);

      yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Wren" });
      yield* runTurn(opened, fake, thread, { runOrdinal: 2 });
      const second = fake.current();
      assert.lengthOf(fake.processes(), 2);
      assert.equal(first.methods().at(-1), "droid.close_session");
      assert.isFalse(loaded[1]!.oldProcessAlive);
      assert.equal(closing[0], loaded[0]!.settings);
      assert.equal(appendOf(decodeJson(loaded[1]!.settings)), `original\n\n${beta}`);
      assert.equal(yield* fs.readFileString(`${settingsPath}.bak-identity`), loaded[0]!.settings);
      assert.deepEqual(second.methods(), [
        "droid.load_session",
        "droid.update_session_settings",
        "droid.add_user_message",
      ]);
      assert.equal(second.requests()[0]?.params["sessionId"], storedId);

      yield* ThreadIdentity.clear(stateDir, THREAD_ID);
      yield* runTurn(opened, fake, thread, { runOrdinal: 3 });
      assert.lengthOf(fake.processes(), 3);
      assert.equal(second.methods().at(-1), "droid.close_session");
      assert.isFalse(loaded[2]!.oldProcessAlive);
      assert.equal(closing[1], loaded[1]!.settings);
      assert.equal(appendOf(decodeJson(loaded[2]!.settings)), "original");
      assert.equal(yield* fs.readFileString(`${settingsPath}.bak-identity`), loaded[1]!.settings);
      assert.lengthOf(opened.all.filter(isTerminal), 3);
      assert.notInclude(sessionStatuses(opened.all), "stopped");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
