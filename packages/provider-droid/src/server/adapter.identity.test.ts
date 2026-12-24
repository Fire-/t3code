// oxlint-disable effecttsgo/node-builtin-import -- take a synchronous disk snapshot inside the fake RPC receiver.
import * as NodeFS from "node:fs";
import { assert, it } from "@effect/vitest";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ThreadIdentity from "@t3tools/provider-core/server/threadIdentity";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  asRecord,
  BACKGROUND_TASK_ID,
  captureLogs,
  completed,
  ensure,
  isTerminal,
  launchBackgroundTask,
  layerTest,
  openRuntime,
  requestsOf,
  resume,
  runTurn,
  sessionStatuses,
  startTurn,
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

const seedSessionFiles = Effect.fnUntraced(function* (
  sessionId: string,
  options: {
    readonly settings?: string;
    readonly withTranscript?: boolean;
    readonly topLevel?: boolean;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* fs.makeTempDirectoryScoped();
  const directory =
    options.topLevel === true
      ? path.join(homeDirectory, ".factory", "sessions")
      : path.join(homeDirectory, ".factory", "sessions", "-private-work-checkout");
  yield* fs.makeDirectory(directory, { recursive: true });
  if (options.withTranscript !== false) {
    yield* fs.writeFileString(path.join(directory, `${sessionId}.jsonl`), "{}\n");
  }
  const settingsPath = path.join(directory, `${sessionId}.settings.json`);
  yield* fs.writeFileString(settingsPath, options.settings ?? original);
  return { directory, homeDirectory, settingsPath };
});

const backgroundTaskCompletedMessage = () => ({
  type: "create_message",
  message: {
    id: "task-completion:3a1b2c3d",
    role: "system",
    content: [
      {
        type: "text",
        text: [
          "Background task completed.",
          `task_id: ${BACKGROUND_TASK_ID}`,
          "type: worker",
          "reason: completed",
          "description: dig",
          "output: sub-ok",
          "",
          `Background task "dig" (${BACKGROUND_TASK_ID}) just completed. This is a new asynchronous completion event.`,
        ].join("\n"),
      },
    ],
    visibility: "llm_only",
  },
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

const memory =
  "<t3_memory>\nNotes from earlier threads.\n## Facts\n[global]\n- F1: Prefers short replies\n</t3_memory>";

it.effect(
  "puts memory between T3's instructions and the name, once, when a session is created",
  () =>
    Effect.gen(function* () {
      const { stateDir } = (yield* ProviderHost.ProviderHost).paths;
      const fake = yield* makeFakeDroid();
      const opened = yield* openRuntime(fake);
      yield* ensure(opened);
      const without = appendOf(requestsOf(fake, "droid.initialize_session")[0]!.params);

      yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Lark", note: "Named together." });
      const thread = yield* ensure(opened, { memory });
      yield* runTurn(opened, fake, thread, { memory });
      assert.equal(
        appendOf(requestsOf(fake, "droid.initialize_session")[1]!.params),
        `${without}\n\n${memory}\n\n${alpha}`,
      );
      const sent = fake.current().requests();
      assert.lengthOf(
        sent.filter(({ params }) => JSON.stringify(params).includes("t3_memory")),
        1,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("keeps memory when a rename rewrites the stored system prompt", () =>
  Effect.gen(function* () {
    const { stateDir } = (yield* ProviderHost.ProviderHost).paths;
    const { homeDirectory, settingsPath } = yield* seedSessionFiles(storedId, {
      settings: JSON.stringify({
        systemPrompt: {
          type: "preset",
          preset: "droid",
          append: `original\n\n${memory}\n\n${alpha}`,
        },
      }),
    });
    const fake = yield* makeFakeDroid({
      sessions: { [storedId]: { settings: FAKE_DROID_DEFAULT_SETTINGS, messages: [] } },
    });
    yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Wren" });
    yield* resume(yield* openRuntime(fake, { homeDirectory }), storedId);
    assert.equal(
      appendOf(decodeJson(NodeFS.readFileSync(settingsPath, "utf8"))),
      `original\n\n${memory}\n\n${beta}`,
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

it.effect(
  "defers identity restart while background work is running and restarts on the first turn after it ends",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = (yield* ProviderHost.ProviderHost).paths;
      const { homeDirectory, settingsPath } = yield* seedSessionFiles(storedId);
      const fake = yield* makeFakeDroid({
        sessions: { [storedId]: { settings: FAKE_DROID_DEFAULT_SETTINGS, messages: [] } },
      });
      yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Lark", note: "Named together." });
      const opened = yield* openRuntime(fake, { homeDirectory, runtimeMode: "auto" });
      const thread = yield* resume(opened, storedId);
      const first = fake.current();

      yield* startTurn(opened.runtime, thread, { runOrdinal: 1, runtimeMode: "auto" });
      yield* launchBackgroundTask(first);
      yield* first.emit(completed(1));
      yield* opened.takeEvent((event) => isTerminal(event) && event.runOrdinal === 1);
      assert.isTrue(yield* opened.runtime.hasPendingBackgroundWork!);

      yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Wren" });
      yield* runTurn(opened, fake, thread, { runOrdinal: 2, runtimeMode: "auto" });
      assert.lengthOf(fake.processes(), 1);
      assert.isTrue(yield* opened.runtime.hasPendingBackgroundWork!);
      assert.equal(
        appendOf(decodeJson(yield* fs.readFileString(settingsPath))),
        `original\n\n${alpha}`,
      );

      yield* first.emit(backgroundTaskCompletedMessage());
      yield* opened.takeEvent(
        (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
      );
      assert.isFalse(yield* opened.runtime.hasPendingBackgroundWork!);

      yield* runTurn(opened, fake, thread, { runOrdinal: 3, runtimeMode: "auto" });
      assert.lengthOf(fake.processes(), 2);
      assert.equal(first.methods().at(-1), "droid.close_session");
      assert.equal(
        appendOf(decodeJson(yield* fs.readFileString(settingsPath))),
        `original\n\n${beta}`,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("waits for an in-flight identity restart before applying setRuntimeMode", () =>
  Effect.gen(function* () {
    const { stateDir } = (yield* ProviderHost.ProviderHost).paths;
    const { homeDirectory } = yield* seedSessionFiles(storedId);
    const closeSeen = yield* Deferred.make<void>();
    let pausedClose = false;
    const fake = yield* makeFakeDroid({
      sessions: { [storedId]: { settings: FAKE_DROID_DEFAULT_SETTINGS, messages: [] } },
      overrides: {
        "droid.close_session": () => {
          if (pausedClose) return undefined;
          pausedClose = true;
          Deferred.doneUnsafe(closeSeen, Exit.void);
          return "silent";
        },
      },
    });
    yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Lark", note: "Named together." });
    const opened = yield* openRuntime(fake, { homeDirectory });
    const thread = yield* resume(opened, storedId);
    const first = fake.current();
    yield* Effect.addFinalizer(() => first.exit(0));
    yield* runTurn(opened, fake, thread, { runOrdinal: 1 });

    yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Wren" });
    const turnFiber = yield* startTurn(opened.runtime, thread, { runOrdinal: 2 }).pipe(
      Effect.forkScoped,
    );
    yield* Deferred.await(closeSeen);

    const second = fake.processes()[1];
    assert.isDefined(second);
    const modeFiber = yield* opened.runtime.setRuntimeMode!({
      providerThread: thread,
      runtimeMode: "full-access",
    }).pipe(Effect.exit, Effect.forkScoped);
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    const methodsBeforeRestartDone = [...second!.methods()];

    yield* first.exit(0);
    const modeExit = yield* Fiber.join(modeFiber);
    yield* Fiber.join(turnFiber);
    yield* second!.emit(completed(2));
    yield* opened.takeEvent((event) => isTerminal(event) && event.runOrdinal === 2);

    assert.deepEqual(methodsBeforeRestartDone, []);
    assert.isTrue(Exit.isSuccess(modeExit));
    assert.equal(second!.methods()[0], "droid.load_session");
    assert.isTrue(
      second!
        .requests()
        .some(
          (request) =>
            request.method === "droid.update_session_settings" &&
            request.params["autonomyLevel"] === "high",
        ),
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect(
  "loads and runs turns with a warning when session settings are missing or malformed",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = (yield* ProviderHost.ProviderHost).paths;
      const logs = captureLogs();

      // Missing settings on resume and refresh.
      const emptyHome = yield* fs.makeTempDirectoryScoped();
      const fakeMissing = yield* makeFakeDroid({
        sessions: { [storedId]: { settings: FAKE_DROID_DEFAULT_SETTINGS, messages: [] } },
      });
      yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Lark", note: "Named together." });
      const openedMissing = yield* openRuntime(fakeMissing, { homeDirectory: emptyHome }).pipe(
        logs.provide,
      );
      const missingThread = yield* resume(openedMissing, storedId).pipe(logs.provide);
      yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Wren" });
      yield* runTurn(openedMissing, fakeMissing, missingThread, { runOrdinal: 1 }).pipe(
        logs.provide,
      );
      assert.lengthOf(fakeMissing.processes(), 1);
      assert.isTrue(fakeMissing.current().isAlive());
      assert.notInclude(fakeMissing.current().methods(), "droid.close_session");

      // Malformed settings on resume.
      const malformed = "{not valid json";
      const { homeDirectory: malformedHome, settingsPath: malformedPath } = yield* seedSessionFiles(
        storedId,
        { settings: malformed },
      );
      const fakeMalformed = yield* makeFakeDroid({
        sessions: { [storedId]: { settings: FAKE_DROID_DEFAULT_SETTINGS, messages: [] } },
      });
      const openedMalformed = yield* openRuntime(fakeMalformed, {
        homeDirectory: malformedHome,
      }).pipe(logs.provide);
      yield* resume(openedMalformed, storedId).pipe(logs.provide);
      assert.equal(yield* fs.readFileString(malformedPath), malformed);
      assert.isFalse(yield* fs.exists(`${malformedPath}.bak-identity`));

      // Settings becomes malformed before an identity refresh: preflight warns and keeps process alive.
      const { homeDirectory: laterHome, settingsPath: laterPath } =
        yield* seedSessionFiles(storedId);
      const fakeLater = yield* makeFakeDroid({
        sessions: { [storedId]: { settings: FAKE_DROID_DEFAULT_SETTINGS, messages: [] } },
      });
      yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Lark", note: "Named together." });
      const openedLater = yield* openRuntime(fakeLater, { homeDirectory: laterHome }).pipe(
        logs.provide,
      );
      const laterThread = yield* resume(openedLater, storedId).pipe(logs.provide);
      const running = fakeLater.current();
      yield* runTurn(openedLater, fakeLater, laterThread, { runOrdinal: 1 }).pipe(logs.provide);

      yield* fs.writeFileString(laterPath, "{broken");
      yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Wren" });
      yield* runTurn(openedLater, fakeLater, laterThread, { runOrdinal: 2 }).pipe(logs.provide);
      assert.lengthOf(fakeLater.processes(), 1);
      assert.isTrue(running.isAlive());
      assert.notInclude(running.methods(), "droid.close_session");
      assert.equal(yield* fs.readFileString(laterPath), "{broken");
      assert.isAtLeast(logs.entries.filter((entry) => entry.level === "Warn").length, 4);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect(
  "skips identity refresh and preserves existing settings when the identity store cannot be read",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = (yield* ProviderHost.ProviderHost).paths;
      const logs = captureLogs();
      const { homeDirectory, settingsPath } = yield* seedSessionFiles(storedId);
      const fake = yield* makeFakeDroid({
        sessions: { [storedId]: { settings: FAKE_DROID_DEFAULT_SETTINGS, messages: [] } },
      });
      yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Lark", note: "Named together." });
      const opened = yield* openRuntime(fake, { homeDirectory }).pipe(logs.provide);
      const thread = yield* resume(opened, storedId).pipe(logs.provide);
      yield* runTurn(opened, fake, thread, { runOrdinal: 1 }).pipe(logs.provide);
      const withIdentity = yield* fs.readFileString(settingsPath);
      assert.equal(appendOf(decodeJson(withIdentity)), `original\n\n${alpha}`);

      // Replace thread-identities.json with a directory so ThreadIdentity.get fails to read it.
      const storePath = path.join(stateDir, "thread-identities.json");
      yield* fs.remove(storePath);
      yield* fs.makeDirectory(storePath);

      yield* runTurn(opened, fake, thread, { runOrdinal: 2 }).pipe(logs.provide);
      assert.lengthOf(fake.processes(), 1);
      assert.equal(yield* fs.readFileString(settingsPath), withIdentity);

      // Resuming while the store cannot be read also leaves the existing block untouched.
      const fakeResume = yield* makeFakeDroid({
        sessions: { [storedId]: { settings: FAKE_DROID_DEFAULT_SETTINGS, messages: [] } },
      });
      const openedResume = yield* openRuntime(fakeResume, { homeDirectory }).pipe(logs.provide);
      yield* resume(openedResume, storedId).pipe(logs.provide);
      assert.equal(yield* fs.readFileString(settingsPath), withIdentity);
      assert.isAtLeast(logs.entries.filter((entry) => entry.level === "Warn").length, 2);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect(
  "locates session settings directly under ~/.factory/sessions without a transcript file",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = (yield* ProviderHost.ProviderHost).paths;
      const { homeDirectory, settingsPath } = yield* seedSessionFiles(storedId, {
        withTranscript: false,
        topLevel: true,
      });
      const fake = yield* makeFakeDroid({
        sessions: { [storedId]: { settings: FAKE_DROID_DEFAULT_SETTINGS, messages: [] } },
      });
      yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Lark", note: "Named together." });
      const opened = yield* openRuntime(fake, { homeDirectory });
      yield* resume(opened, storedId);

      assert.equal(
        appendOf(decodeJson(yield* fs.readFileString(settingsPath))),
        `original\n\n${alpha}`,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect(
  "preserves custom systemPrompt fields and leaves non-trailing identity tags untouched",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = (yield* ProviderHost.ProviderHost).paths;
      const customPrompt =
        '{ "autonomyLevel": "off", "systemPrompt": { "type": "custom", "preset": "team-droid", "append": "Explain <thread_identity>example</thread_identity> first.", "keep": true } }\n';
      const { homeDirectory, settingsPath } = yield* seedSessionFiles(storedId, {
        settings: customPrompt,
      });
      const fake = yield* makeFakeDroid({
        sessions: { [storedId]: { settings: FAKE_DROID_DEFAULT_SETTINGS, messages: [] } },
      });
      yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Lark", note: "Named together." });
      const opened = yield* openRuntime(fake, { homeDirectory });
      const thread = yield* resume(opened, storedId);

      assert.deepEqual(decodeJson(yield* fs.readFileString(settingsPath)), {
        autonomyLevel: "off",
        systemPrompt: {
          type: "custom",
          preset: "team-droid",
          append: `Explain <thread_identity>example</thread_identity> first.\n\n${alpha}`,
          keep: true,
        },
      });

      yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Wren" });
      yield* runTurn(opened, fake, thread, { runOrdinal: 1 });
      assert.deepEqual(decodeJson(yield* fs.readFileString(settingsPath)), {
        autonomyLevel: "off",
        systemPrompt: {
          type: "custom",
          preset: "team-droid",
          append: `Explain <thread_identity>example</thread_identity> first.\n\n${beta}`,
          keep: true,
        },
      });

      yield* ThreadIdentity.clear(stateDir, THREAD_ID);
      yield* runTurn(opened, fake, thread, { runOrdinal: 2 });
      assert.deepEqual(decodeJson(yield* fs.readFileString(settingsPath)), {
        autonomyLevel: "off",
        systemPrompt: {
          type: "custom",
          preset: "team-droid",
          append: "Explain <thread_identity>example</thread_identity> first.",
          keep: true,
        },
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect(
  "adds only the identity block to an imported session without systemPrompt and removes systemPrompt on clear",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { stateDir } = (yield* ProviderHost.ProviderHost).paths;
      const imported = '{ "autonomyLevel": "off", "custom": { "keep": 42 } }\n';
      const { homeDirectory, settingsPath } = yield* seedSessionFiles(storedId, {
        settings: imported,
      });
      const fake = yield* makeFakeDroid({
        sessions: { [storedId]: { settings: FAKE_DROID_DEFAULT_SETTINGS, messages: [] } },
      });
      yield* ThreadIdentity.set(stateDir, THREAD_ID, { name: "Lark", note: "Named together." });
      const opened = yield* openRuntime(fake, { homeDirectory });
      const thread = yield* resume(opened, storedId);

      assert.deepEqual(decodeJson(yield* fs.readFileString(settingsPath)), {
        autonomyLevel: "off",
        custom: { keep: 42 },
        systemPrompt: {
          type: "preset",
          preset: "droid",
          append: alpha,
        },
      });

      yield* ThreadIdentity.clear(stateDir, THREAD_ID);
      yield* runTurn(opened, fake, thread, { runOrdinal: 1 });
      assert.deepEqual(decodeJson(yield* fs.readFileString(settingsPath)), {
        autonomyLevel: "off",
        custom: { keep: 42 },
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
