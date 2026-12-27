import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { threadErrorSummary } from "@t3tools/shared/orchestrationV2ThreadError";

import {
  assistantSays,
  BACKGROUND_TASK_ID,
  beginTurn,
  captureLogs,
  completed,
  compactTurn,
  ensure,
  isTerminal,
  launchBackgroundTask,
  layerTest,
  openItems,
  openRuntime,
  providerThreadUpdates,
  resume,
  runTurn,
  sessionLastErrors,
  sessionStatuses,
  startTurn,
  steerBegunTurn,
  steerMessageIdFor,
  terminals,
  type Events,
  type OpenRuntime,
} from "./adapterHarness.testkit.ts";
import {
  FAKE_DROID_DEFAULT_SETTINGS,
  makeFakeDroid,
  type FakeDroidOptions,
  type FakeDroidProcess,
  type FakeDroidReply,
} from "./fakeDroid.testkit.ts";

const TEN_MINUTES = Duration.minutes(10);
const JUST_UNDER_TEN_MINUTES = Duration.millis(10 * 60_000 - 1);
const ONE_MILLI = Duration.millis(1);
const CANCEL_TIMEOUT = Duration.seconds(2);

const EXEC_CALL = {
  type: "tool_call",
  toolUse: { type: "tool_use", id: "tool-1", name: "Execute", input: { command: "sleep 3600" } },
};

const EXEC_RESULT = { type: "tool_result", toolUseId: "tool-1", content: "", isError: false };

const EXEC_PERMISSION = {
  toolUses: [
    {
      toolUse: {
        type: "tool_use",
        id: "tool-1",
        name: "Execute",
        input: { command: "rm -rf build" },
      },
      confirmationType: "exec",
      details: { type: "exec", fullCommand: "rm -rf build", command: "rm" },
    },
  ],
  options: [
    { label: "Yes, allow", value: "proceed_once" },
    { label: "No, cancel", value: "cancel" },
  ],
};

const QUESTION = {
  toolCallId: "call-1",
  questions: [
    {
      index: 0,
      topic: "Language",
      question: "Which language should the script use?",
      options: ["TypeScript", "Rust"],
    },
  ],
};

const silentTurn = Effect.fnUntraced(function* (
  runtimeMode: "auto" | "approval-required" = "auto",
) {
  const fake = yield* makeFakeDroid();
  yield* fake.deliverGroupSignals;
  const begun = yield* beginTurn(fake, { runtimeMode });
  return { fake, ...begun };
});

const observedInterrupt = Effect.fnUntraced(function* (
  interrupt: () => FakeDroidReply | undefined,
) {
  const interruptSeen = yield* Deferred.make<void>();
  const overrides: FakeDroidOptions["overrides"] = {
    "droid.interrupt_session": () => {
      Deferred.doneUnsafe(interruptSeen, Exit.void);
      return interrupt();
    },
  };
  return { interruptSeen, overrides };
});

/** A silent turn with a background subagent, on a Droid that answers the interrupt and no more. */
const silentTurnBesideTask = Effect.fnUntraced(function* () {
  const { interruptSeen, overrides } = yield* observedInterrupt(() => undefined);
  const fake = yield* makeFakeDroid({ overrides });
  yield* fake.deliverGroupSignals;
  const begun = yield* beginTurn(fake, { runtimeMode: "auto" });
  yield* launchBackgroundTask(begun.process);
  return { interruptSeen, ...begun };
});

/**
 * Waits for the event the predicate names. Droid's events reach the test a step behind the
 * adapter, so an event that is observed shows the turn was still alive when it was handled; a
 * terminal that comes first fails the test instead of letting it wait.
 */
const observe = Effect.fnUntraced(function* (
  opened: OpenRuntime,
  predicate: (event: Events[number]) => boolean,
) {
  const event = yield* opened.takeEvent(
    (candidate) => isTerminal(candidate) || predicate(candidate),
  );
  if (isTerminal(event)) return assert.fail("the turn ended before the event it was waiting for");
  return event;
});

const isAssistantText = (text: string) => (event: Events[number]) =>
  event.type === "turn_item.updated" &&
  event.turnItem.type === "assistant_message" &&
  event.turnItem.status === "completed" &&
  event.turnItem.text === text;

const says = Effect.fnUntraced(function* (
  opened: OpenRuntime,
  process: FakeDroidProcess,
  id: string,
  text: string,
) {
  yield* assistantSays(process, id, text);
  yield* observe(opened, isAssistantText(text));
});

const isCommandItem = (status: string) => (event: Events[number]) =>
  event.type === "turn_item.updated" &&
  event.turnItem.type === "command_execution" &&
  event.turnItem.status === status;

const isRequestWith = (status: string) => (event: Events[number]) =>
  event.type === "runtime_request.updated" && event.runtimeRequest.status === status;

/** The terminal of a turn the watchdog ended, with everything that has to go with it. */
const assertWatchdogTerminal = (opened: OpenRuntime, terminal: Events[number]) => {
  assert.isTrue(terminal.type === "turn.terminal");
  if (terminal.type !== "turn.terminal") return;
  assert.strictEqual(terminal.status, "failed");
  assert.strictEqual(terminal.threadDisposition, "broken");
  assert.strictEqual(terminal.failure?.code, "inactivity_timeout");
  assert.strictEqual(terminal.failure?.class, "transport_error");
  assert.isTrue("failureItemOrdinal" in terminal);
  const errorAt = opened.all.findIndex(
    (event) =>
      event.type === "turn_item.updated" &&
      event.turnItem.type === "error" &&
      "failureItemOrdinal" in terminal &&
      event.turnItem.ordinal === terminal.failureItemOrdinal,
  );
  assert.isAbove(errorAt, -1, "an error item carries the failure ordinal");
  assert.isBelow(errorAt, opened.all.indexOf(terminal), "the error item comes first");
};

const assertTornDown = Effect.fnUntraced(function* (
  opened: OpenRuntime,
  process: FakeDroidProcess,
) {
  const streamExit = yield* Deferred.await(opened.streamEnded);
  assert.isTrue(Exit.isSuccess(streamExit), "the kill ends the event stream; it does not fail it");
  assert.strictEqual(
    process.methods().at(-1),
    "droid.interrupt_session",
    "Droid is asked to stop, and nothing follows the kill",
  );
  assert.deepStrictEqual(process.signals(), ["SIGTERM"], "the process group is killed once");
  assert.strictEqual(terminals(opened.all).length, 1, "exactly one terminal");
  const statuses = sessionStatuses(opened.all);
  assert.strictEqual(statuses.at(-1), "stopped");
  assert.include(statuses, "error", "the session reports the failure before it stops");
  assert.notInclude(statuses.slice(statuses.indexOf("error")), "ready", "never usable again");
  assert.strictEqual(providerThreadUpdates(opened.all).at(-1)?.status, "error");
});

describe("DroidAdapterV2 inactivity watchdog", () => {
  it.effect(
    "[VAL-WD-001] ten minutes without a Droid event end the turn failed and broken: the error item first, then the terminal",
    () => {
      const logs = captureLogs();
      return Effect.gen(function* () {
        const { opened, process } = yield* silentTurn();
        yield* says(opened, process, "reply-1", "Looking into it.");

        yield* TestClock.adjust(TEN_MINUTES);
        const terminal = yield* opened.takeEvent(isTerminal);

        assertWatchdogTerminal(opened, terminal);
        assert.include(
          terminal.type === "turn.terminal" ? (terminal.failure?.message ?? "") : "",
          "stopped responding",
        );
        assert.isTrue(
          logs.entries.some(
            (entry) => entry.level === "Warn" && /silent for 10 minutes/u.test(entry.text),
          ),
          "the silence is logged",
        );
        yield* assertTornDown(opened, process);
      }).pipe(logs.provide, Effect.scoped, Effect.provide(layerTest));
    },
  );

  it.effect(
    "[VAL-WD-002] it does not fire early, and every Droid event starts the ten minutes over",
    () =>
      Effect.gen(function* () {
        const { opened, process } = yield* silentTurn();

        // One millisecond short of the limit, an event arrives and the turn is still there.
        yield* TestClock.adjust(JUST_UNDER_TEN_MINUTES);
        assert.strictEqual(terminals(opened.all).length, 0);
        yield* says(opened, process, "reply-1", "One.");

        // Nine silent minutes later the first window has long passed. Only the event kept it open.
        yield* TestClock.adjust(Duration.minutes(9));
        assert.strictEqual(terminals(opened.all).length, 0);
        yield* says(opened, process, "reply-2", "Two.");

        // Short of ten minutes from the last event: nothing. At ten: the terminal.
        yield* TestClock.adjust(JUST_UNDER_TEN_MINUTES);
        assert.strictEqual(terminals(opened.all).length, 0, "not before ten minutes of silence");
        yield* TestClock.adjust(ONE_MILLI);
        const terminal = yield* opened.takeEvent(isTerminal);

        assertWatchdogTerminal(opened, terminal);
        yield* assertTornDown(opened, process);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "[VAL-WD-003] it waits while a tool runs, however long, and fires ten silent minutes after the tool's result",
    () =>
      Effect.gen(function* () {
        const { opened, process } = yield* silentTurn();
        yield* process.emit(EXEC_CALL);
        yield* observe(opened, isCommandItem("running"));

        yield* TestClock.adjust(Duration.minutes(25));
        assert.strictEqual(terminals(opened.all).length, 0, "a running tool is not silence");

        yield* process.emit(EXEC_RESULT);
        yield* observe(opened, isCommandItem("completed"));

        yield* TestClock.adjust(JUST_UNDER_TEN_MINUTES);
        assert.strictEqual(terminals(opened.all).length, 0, "the window began at the result");
        yield* TestClock.adjust(ONE_MILLI);
        const terminal = yield* opened.takeEvent(isTerminal);

        assertWatchdogTerminal(opened, terminal);
        yield* assertTornDown(opened, process);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "it waits while an awaited Task resume of a still-running child blocks the turn, and fires ten silent minutes after its result",
    () =>
      Effect.gen(function* () {
        const { opened, process } = yield* silentTurn();
        yield* launchBackgroundTask(process);
        const resumeId = "chatcmpl-tool-resume";
        const input = { description: "dig more", prompt: "Go on.", resume: BACKGROUND_TASK_ID };
        yield* process.emit({
          type: "tool_call",
          toolUse: {
            type: "tool_use",
            id: resumeId,
            name: "Task",
            input: { ...input, await: true },
          },
        });
        yield* process.emit({
          type: "child_session_available",
          childSessionId: BACKGROUND_TASK_ID,
          toolUseId: resumeId,
          description: "dig more",
        });
        yield* observe(
          opened,
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.prompt === "Go on." &&
            event.subagent.status === "failed",
        );

        yield* TestClock.adjust(Duration.minutes(25));
        assert.strictEqual(terminals(opened.all).length, 0, "Droid is waiting on the child");

        yield* process.emit({
          type: "tool_result",
          toolUseId: resumeId,
          content: `session_id: ${BACKGROUND_TASK_ID}\n\nfirst-done`,
          isError: false,
        });
        yield* observe(
          opened,
          (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
        );

        yield* TestClock.adjust(JUST_UNDER_TEN_MINUTES);
        assert.strictEqual(terminals(opened.all).length, 0, "the window began at the result");
        yield* TestClock.adjust(ONE_MILLI);
        const terminal = yield* opened.takeEvent(isTerminal);

        assertWatchdogTerminal(opened, terminal);
        yield* assertTornDown(opened, process);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  describe("[VAL-WD-004] it waits while Droid's request is open", () => {
    const cases = [
      {
        name: "a permission request",
        method: "droid.request_permission",
        params: EXEC_PERMISSION,
        answer: { decision: "accept" } as const,
        opens: isRequestWith("pending"),
        settles: isRequestWith("resolved"),
      },
      {
        name: "a question",
        method: "droid.ask_user",
        params: QUESTION,
        answer: { answers: { "question-0": "Rust" } },
        opens: isRequestWith("pending"),
        settles: isRequestWith("resolved"),
      },
    ];

    it.effect.each(cases)(
      "$name that nobody has answered is not silence, and the ten minutes begin when it is answered",
      ({ method, params, answer, opens, settles }) =>
        Effect.gen(function* () {
          const { opened, process } = yield* silentTurn("approval-required");
          yield* process.emitInbound("inbound-1", method, params);
          const shown = yield* observe(opened, opens);
          if (shown.type !== "runtime_request.updated") return assert.fail("no request");

          yield* TestClock.adjust(Duration.minutes(25));
          assert.strictEqual(terminals(opened.all).length, 0, "an open request is not silence");

          yield* opened.runtime.respondToRuntimeRequest({
            requestId: shown.runtimeRequest.id,
            ...answer,
          });
          yield* observe(opened, settles);

          yield* TestClock.adjust(JUST_UNDER_TEN_MINUTES);
          assert.strictEqual(terminals(opened.all).length, 0, "the window began at the answer");
          yield* TestClock.adjust(ONE_MILLI);
          const terminal = yield* opened.takeEvent(isTerminal);

          assertWatchdogTerminal(opened, terminal);
          assert.isTrue(process.answers().some((reply) => reply.id === "inbound-1"));
          yield* assertTornDown(opened, process);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
  });

  it.effect(
    "[VAL-WD-005] with a background task listed, a silent turn Droid cancels fails alone: the task and the session live on",
    () =>
      Effect.gen(function* () {
        const { opened, process, providerThread, interruptSeen } = yield* silentTurnBesideTask();
        yield* TestClock.adjust(TEN_MINUTES);
        yield* Deferred.await(interruptSeen);
        assert.strictEqual(terminals(opened.all).length, 0, "not before Droid has cancelled");
        yield* process.emit(completed(1, "cancelled"));
        const terminal = yield* opened.takeEvent(isTerminal);

        assert.isTrue(terminal.type === "turn.terminal");
        if (terminal.type !== "turn.terminal") return;
        assert.strictEqual(terminal.status, "failed");
        assert.strictEqual(terminal.failure?.code, "inactivity_timeout");
        assert.strictEqual(terminal.threadDisposition, "reusable");
        yield* TestClock.adjust(TEN_MINUTES);
        assert.deepStrictEqual(process.signals(), [], "nothing is killed");
        assert.strictEqual(
          providerThreadUpdates(opened.all).at(-1)?.pendingBackgroundTasks?.length,
          1,
        );

        yield* startTurn(opened.runtime, providerThread, { runOrdinal: 2, runtimeMode: "auto" });
        yield* process.emit(completed(2));
        const next = yield* opened.takeEvent(isTerminal);
        assert.isTrue(next.type === "turn.terminal" && next.status === "completed");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "[VAL-WD-005] a Droid that does not confirm the cancel is killed: what is open settles and the background tasks are cleared",
    () =>
      Effect.gen(function* () {
        const { opened, process, interruptSeen } = yield* silentTurnBesideTask();
        // A message Droid has started and not finished.
        yield* process.emit({
          type: "assistant_text_delta",
          messageId: "reply-open",
          blockIndex: 0,
          textDelta: "Half a thou",
        });
        yield* observe(
          opened,
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.status === "running",
        );
        assert.deepStrictEqual(
          [
            yield* opened.runtime.hasPendingBackgroundWork!,
            providerThreadUpdates(opened.all).at(-1)?.pendingBackgroundTasks?.length,
          ],
          [true, 1],
          "a background task is listed before the watchdog fires",
        );

        yield* TestClock.adjust(TEN_MINUTES);
        yield* Deferred.await(interruptSeen);
        assert.deepStrictEqual(process.signals(), [], "not before Droid had time to confirm");
        yield* TestClock.adjust(CANCEL_TIMEOUT);
        const terminal = yield* opened.takeEvent(isTerminal);
        const terminalAt = opened.all.indexOf(terminal);

        assertWatchdogTerminal(opened, terminal);
        yield* assertTornDown(opened, process);
        assert.deepStrictEqual(openItems(opened.all), [], "no item is left running");
        const subagents = opened.all.flatMap((event) =>
          event.type === "subagent.updated" ? [event.subagent] : [],
        );
        assert.strictEqual(subagents.at(-1)?.status, "failed");
        assert.isNotNull(subagents.at(-1)?.completedAt);
        assert.deepStrictEqual(
          providerThreadUpdates(opened.all).at(-1)?.pendingBackgroundTasks,
          [],
        );
        const clearedAt = opened.all.findIndex(
          (event, index) =>
            index > 0 &&
            event.type === "provider_thread.updated" &&
            (event.providerThread.pendingBackgroundTasks?.length ?? 0) === 0 &&
            opened.all
              .slice(0, index)
              .some(
                (earlier) =>
                  earlier.type === "provider_thread.updated" &&
                  (earlier.providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
              ),
        );
        assert.isBelow(clearedAt, terminalAt, "the roster is cleared before the terminal");
        assert.deepStrictEqual(
          [
            yield* opened.runtime.hasPendingBackgroundWork!,
            yield* opened.runtime.hasPendingBackgroundWorkForThread!(
              providerThreadUpdates(opened.all).at(-1)!,
            ),
          ],
          [false, false],
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  describe("[VAL-WD-006] it never fires outside a turn and never adds a second terminal", () => {
    it.effect("with no turn running, time passing does nothing", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeDroid();
        yield* fake.deliverGroupSignals;
        const opened = yield* openRuntime(fake, { runtimeMode: "auto" });
        const thread = yield* ensure(opened, { runtimeMode: "auto" });
        const process = fake.current();
        const statuses = sessionStatuses(opened.all).length;

        yield* TestClock.adjust(Duration.minutes(30));

        assert.strictEqual(terminals(opened.all).length, 0);
        assert.strictEqual(sessionStatuses(opened.all).length, statuses);
        assert.deepStrictEqual(process.signals(), []);
        assert.deepStrictEqual(process.methods(), ["droid.initialize_session"]);
        assert.isFalse(Deferred.isDoneUnsafe(opened.streamEnded));
        const terminal = yield* runTurn(opened, fake, thread, { runtimeMode: "auto" });
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("after the turn ended, time passing adds nothing and the session stays up", () =>
      Effect.gen(function* () {
        const { fake, opened, providerThread, process } = yield* silentTurn();
        yield* process.emit(completed(1));
        yield* opened.takeEvent(isTerminal);

        yield* TestClock.adjust(Duration.minutes(30));

        assert.strictEqual(terminals(opened.all).length, 1);
        assert.deepStrictEqual(process.signals(), []);
        assert.isFalse(Deferred.isDoneUnsafe(opened.streamEnded));
        assert.strictEqual(sessionStatuses(opened.all).at(-1), "ready");
        const next = yield* runTurn(opened, fake, providerThread, {
          runOrdinal: 2,
          runtimeMode: "auto",
        });
        assert.isTrue(next.type === "turn.terminal" && next.status === "completed");
        yield* TestClock.adjust(Duration.minutes(30));
        assert.strictEqual(terminals(opened.all).length, 2);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "a completion that arrives as the limit is about to pass is the turn's only terminal, and nothing is killed",
      () =>
        Effect.gen(function* () {
          const { opened, process } = yield* silentTurn();

          yield* TestClock.adjust(JUST_UNDER_TEN_MINUTES);
          yield* process.emit(completed(1));
          const terminal = yield* opened.takeEvent(isTerminal);
          yield* TestClock.adjust(TEN_MINUTES);

          assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
          assert.strictEqual(terminals(opened.all).length, 1);
          assert.deepStrictEqual(process.signals(), []);
          assert.isFalse(Deferred.isDoneUnsafe(opened.streamEnded));
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("a completion that arrives after the watchdog fired adds no second terminal", () =>
      Effect.gen(function* () {
        const { opened, process } = yield* silentTurn();

        yield* TestClock.adjust(TEN_MINUTES);
        yield* opened.takeEvent(isTerminal);
        yield* Deferred.await(opened.streamEnded);
        yield* process.emit(completed(1));
        yield* TestClock.adjust(TEN_MINUTES);

        assert.strictEqual(terminals(opened.all).length, 1);
        assert.strictEqual(terminals(opened.all)[0]?.status, "failed");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("a completion and the limit landing together leave exactly one terminal", () =>
      Effect.gen(function* () {
        const { opened, process } = yield* silentTurn();

        yield* Effect.all([process.emit(completed(1)), TestClock.adjust(TEN_MINUTES)], {
          concurrency: "unbounded",
        });
        yield* opened.takeEvent(isTerminal);
        yield* TestClock.adjust(TEN_MINUTES);

        assert.strictEqual(terminals(opened.all).length, 1);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
  });

  it.effect(
    "a compaction is ended by compact_session's own timeout, long before the watchdog could fire, and the thread stays reusable",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeDroid({
          sessions: {
            "stored-session": {
              settings: FAKE_DROID_DEFAULT_SETTINGS,
              messages: [
                { id: "u1", role: "user", content: [{ type: "text", text: "first" }] },
                { id: "a1", role: "assistant", content: [{ type: "text", text: "ok" }] },
              ],
            },
          },
          overrides: { "droid.compact_session": () => "silent" },
        });
        yield* fake.deliverGroupSignals;
        const opened = yield* openRuntime(fake, { runtimeMode: "auto" });
        const thread = yield* resume(opened, "stored-session");
        const process = fake.current();
        yield* compactTurn(opened.runtime, thread, { runOrdinal: 2, runtimeMode: "auto" });
        yield* observe(opened, (event) => event.type === "provider_turn.updated");

        // Droid says little while it compacts: a settings report is all that comes.
        yield* TestClock.adjust(Duration.seconds(200));
        yield* process.emit(
          { type: "settings_updated", settings: FAKE_DROID_DEFAULT_SETTINGS },
          null,
        );
        yield* process.settle;
        assert.strictEqual(terminals(opened.all).length, 0);

        yield* TestClock.adjust(Duration.seconds(40));
        const terminal = yield* opened.takeEvent(isTerminal);

        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "failed");
        assert.strictEqual(
          terminal.type === "turn.terminal" ? terminal.failure?.code : "",
          "compaction_failed",
          "the request's own timeout ended it, not the watchdog",
        );
        assert.strictEqual(
          terminal.type === "turn.terminal" ? terminal.threadDisposition : "",
          "reusable",
        );
        assert.deepStrictEqual(process.signals(), []);
        assert.isFalse(Deferred.isDoneUnsafe(opened.streamEnded));
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("DroidAdapterV2 long rate-limit waits", () => {
  const TWO_MINUTES = Duration.minutes(2);
  // Droid's own retry time from the incident: 3 h 10 min after the wait was scheduled.
  const INCIDENT_DELAY_MS = 11_400_331;

  const waitLine = (
    sessionId: string,
    options: { readonly at?: string; readonly delay?: number; readonly statusCode?: number } = {},
  ) =>
    `[${options.at ?? "1970-01-01T00:00:01.000Z"}] INFO: [LLM] Retry wait scheduled | Context: ${JSON.stringify(
      {
        attempt: 1,
        modelId: "custom",
        assistantMessageId: "oneshot-assistant-1",
        delay: options.delay ?? INCIDENT_DELAY_MS,
        failureReason: "throttling",
        statusCode: options.statusCode ?? 429,
        tags: { clientType: "cli", sessionId, inputFormat: "stream-jsonrpc" },
      },
    )}`;

  /** A turn on a Droid whose home holds a log with the lines `lines` gives for its session. */
  const turnWithLog = Effect.fnUntraced(function* (
    lines: (sessionId: string) => ReadonlyArray<string>,
    options: FakeDroidOptions = {},
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-droid-home-" });
    const fake = yield* makeFakeDroid(options);
    yield* fake.deliverGroupSignals;
    const begun = yield* beginTurn(fake, { runtimeMode: "auto", homeDirectory: home });
    const logPath = path.join(home, ".factory", "logs", "droid-log-single.log");
    yield* fileSystem.makeDirectory(path.dirname(logPath), { recursive: true });
    const sessionId = begun.process.sessionId();
    if (sessionId === undefined) return assert.fail("the fake Droid has no session");
    const writeLog = (next: (sessionId: string) => ReadonlyArray<string>) =>
      fileSystem.writeFileString(logPath, [...next(sessionId), ""].join("\n"));
    yield* writeLog(lines);
    return { ...begun, writeLog };
  });

  it.effect(
    "two silent minutes on a long 429 wait end the turn as a usage limit reset at Droid's retry time, then stop Droid",
    () =>
      Effect.gen(function* () {
        const { opened, process } = yield* turnWithLog((sessionId) => [
          waitLine(sessionId),
          waitLine("another-session", { delay: 60 * 60_000 }),
        ]);

        yield* TestClock.adjust(Duration.millis(2 * 60_000 - 1));
        assert.strictEqual(terminals(opened.all).length, 0, "not before two silent minutes");
        yield* TestClock.adjust(ONE_MILLI);
        const terminal = yield* opened.takeEvent(isTerminal);

        assert.isTrue(terminal.type === "turn.terminal");
        if (terminal.type !== "turn.terminal") return;
        const resetAt = DateTime.formatIso(DateTime.makeUnsafe(1_000 + INCIDENT_DELAY_MS));
        assert.strictEqual(terminal.status, "failed");
        assert.strictEqual(terminal.threadDisposition, "broken");
        assert.strictEqual(terminal.failure?.class, "usage_limit");
        assert.strictEqual(terminal.failure?.code, "model_rate_limited");
        assert.strictEqual(terminal.failure?.retryable, false);
        assert.strictEqual(terminal.failure?.resetAt, resetAt);
        assert.include(terminal.failure?.message ?? "", "rate limit");
        assert.include(terminal.failure?.message ?? "", resetAt);
        assert.isTrue("failureItemOrdinal" in terminal, "an error item goes with it");

        yield* assertTornDown(opened, process);
        // What the thread's projection reads: the failure beside the session's last error.
        const summary = threadErrorSummary(
          terminal.failure,
          sessionLastErrors(opened.all).at(-1) ?? null,
        );
        assert.strictEqual(summary.lastErrorClass, "usage_limit");
        assert.strictEqual(summary.usageLimitResetAt, resetAt);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "an event after a check that found nothing starts a new quiet window, checked again two minutes on",
    () =>
      Effect.gen(function* () {
        const { opened, process, writeLog } = yield* turnWithLog(() => []);
        yield* TestClock.adjust(TWO_MINUTES);
        yield* says(opened, process, "reply-1", "Still here.");
        yield* writeLog((sessionId) => [waitLine(sessionId, { at: "1970-01-01T00:02:00.000Z" })]);

        yield* TestClock.adjust(Duration.millis(2 * 60_000 - 1));
        assert.strictEqual(terminals(opened.all).length, 0);
        yield* TestClock.adjust(ONE_MILLI);
        const terminal = yield* opened.takeEvent(isTerminal);

        assert.strictEqual(
          terminal.type === "turn.terminal" ? terminal.failure?.resetAt : null,
          DateTime.formatIso(DateTime.makeUnsafe(120_000 + INCIDENT_DELAY_MS)),
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "a long wait that shows up in the log only after the two-minute check ends the turn as a usage limit at ten minutes",
    () =>
      Effect.gen(function* () {
        const { opened, writeLog } = yield* turnWithLog(() => []);
        yield* TestClock.adjust(TWO_MINUTES);
        assert.strictEqual(terminals(opened.all).length, 0);
        yield* writeLog((sessionId) => [waitLine(sessionId, { at: "1970-01-01T00:03:00.000Z" })]);

        yield* TestClock.adjust(Duration.minutes(8));
        const terminal = yield* opened.takeEvent(isTerminal);

        assert.strictEqual(
          terminal.type === "turn.terminal" ? terminal.failure?.class : null,
          "usage_limit",
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  const NO_LONG_WAIT = [
    { name: "no retry wait at all", lines: (_id: string) => [] },
    { name: "only another session's wait", lines: (_id: string) => [waitLine("another-session")] },
    {
      name: "a wait for another status",
      lines: (id: string) => [waitLine(id, { statusCode: 529 })],
    },
    { name: "a short wait", lines: (id: string) => [waitLine(id, { delay: 4 * 60_000 })] },
    {
      name: "a wait from before the turn",
      lines: (id: string) => [waitLine(id, { at: "1969-12-31T23:59:00.000Z" })],
    },
    {
      name: "a wait line that does not parse",
      lines: (id: string) => [
        `[1970-01-01T00:00:01.000Z] INFO: [LLM] Retry wait scheduled | Context: {"delay":${INCIDENT_DELAY_MS},"statusCode":429,"tags":{"sessionId":"${id}"`,
      ],
    },
  ];

  it.effect.each(NO_LONG_WAIT)(
    "with $name in the log, the silence still ends as Droid stopping responding at ten minutes",
    ({ lines }) =>
      Effect.gen(function* () {
        const { opened, process } = yield* turnWithLog(lines);

        yield* TestClock.adjust(TWO_MINUTES);
        assert.strictEqual(terminals(opened.all).length, 0);
        yield* TestClock.adjust(Duration.millis(8 * 60_000 - 1));
        assert.strictEqual(terminals(opened.all).length, 0);
        yield* TestClock.adjust(ONE_MILLI);
        const terminal = yield* opened.takeEvent(isTerminal);

        assertWatchdogTerminal(opened, terminal);
        yield* assertTornDown(opened, process);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  describe("while a background command runs", () => {
    const COMMAND = "tool-copy";

    /** The thread lists a fireAndForget command, and its next turn sits out a long 429 wait. */
    const limitedTurnBesideCommand = Effect.fnUntraced(function* (
      interrupt: () => FakeDroidReply | undefined,
    ) {
      const { interruptSeen, overrides } = yield* observedInterrupt(interrupt);
      const limited = yield* turnWithLog((id) => [waitLine(id)], { overrides });
      const { opened, process, providerThread } = limited;
      yield* process.emit({
        type: "tool_call",
        toolUse: {
          type: "tool_use",
          id: COMMAND,
          name: "Execute",
          input: { command: "bash copy.sh", fireAndForget: true },
        },
      });
      yield* process.emit({
        type: "tool_result",
        toolUseId: COMMAND,
        content: "Background process started (PID: 59439)",
        isError: false,
      });
      yield* process.emit(completed(1));
      yield* opened.takeEvent(isTerminal);
      yield* startTurn(opened.runtime, providerThread, { runOrdinal: 2, runtimeMode: "auto" });
      yield* TestClock.adjust(TWO_MINUTES);
      yield* Deferred.await(interruptSeen);
      return limited;
    });

    const listed = (opened: OpenRuntime) =>
      providerThreadUpdates(opened.all)
        .at(-1)
        ?.pendingBackgroundTasks?.map((task) => task.taskId);

    it.effect(
      "a long wait ends the turn as a usage limit once Droid confirms the cancel, and the command and session live on",
      () =>
        Effect.gen(function* () {
          const { opened, process, providerThread } = yield* limitedTurnBesideCommand(
            () => undefined,
          );
          assert.strictEqual(terminals(opened.all).length, 1, "not before Droid has cancelled");
          yield* process.emit(completed(2, "cancelled"));
          const terminal = yield* opened.takeEvent(isTerminal);

          assert.isTrue(terminal.type === "turn.terminal");
          if (terminal.type !== "turn.terminal") return;
          assert.strictEqual(terminal.status, "failed");
          assert.strictEqual(terminal.threadDisposition, "reusable");
          assert.strictEqual(terminal.failure?.class, "usage_limit");
          assert.strictEqual(
            terminal.failure?.resetAt,
            DateTime.formatIso(DateTime.makeUnsafe(1_000 + INCIDENT_DELAY_MS)),
          );
          yield* process.settle;
          assert.deepStrictEqual(process.signals(), [], "nothing is killed");
          assert.deepStrictEqual(listed(opened), [COMMAND]);

          // What limit recovery does at the reset, on the same process.
          yield* startTurn(opened.runtime, providerThread, { runOrdinal: 3, runtimeMode: "auto" });
          yield* process.emit(completed(3));
          const resumed = yield* opened.takeEvent(isTerminal);
          assert.isTrue(resumed.type === "turn.terminal" && resumed.status === "completed");
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "a cancel Droid does not confirm leaves the turn open for Droid's own retry, and nothing is killed",
      () =>
        Effect.gen(function* () {
          const { opened, process } = yield* limitedTurnBesideCommand(() => "silent");
          yield* TestClock.adjust(Duration.millis(INCIDENT_DELAY_MS));
          yield* process.settle;
          assert.strictEqual(terminals(opened.all).length, 1, "only the first turn has ended");
          assert.deepStrictEqual(process.signals(), []);
          assert.deepStrictEqual(listed(opened), [COMMAND]);

          yield* process.emit(completed(2));
          const terminal = yield* opened.takeEvent(isTerminal);
          assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect.each([
      {
        title: "a cancel Droid confirms late still ends the turn as a usage limit",
        reason: "cancelled",
        failureClass: "usage_limit",
        discarded: [steerMessageIdFor(1)],
      },
      {
        title:
          "a retry that fails after an unconfirmed cancel does not report the queued steer lost",
        reason: "error",
        failureClass: "provider_error",
        discarded: [],
      },
    ])("$title", ({ reason, failureClass, discarded }) =>
      Effect.gen(function* () {
        const { interruptSeen, overrides } = yield* observedInterrupt(() => "silent");
        const begun = yield* turnWithLog((id) => [waitLine(id)], { overrides });
        yield* launchBackgroundTask(begun.process);
        yield* begun.process.settle;
        yield* TestClock.adjust(TWO_MINUTES);
        yield* Deferred.await(interruptSeen);
        yield* TestClock.adjust(CANCEL_TIMEOUT);
        yield* steerBegunTurn(begun);
        yield* begun.process.emit(completed(1, reason));
        const terminal = yield* begun.opened.takeEvent(isTerminal);

        assert.isTrue(terminal.type === "turn.terminal");
        if (terminal.type !== "turn.terminal") return;
        assert.strictEqual(terminal.status, "failed");
        assert.strictEqual(terminal.failure?.class, failureClass);
        assert.deepStrictEqual(
          begun.opened.all.flatMap((event) =>
            event.type === "steer.discarded" ? [String(event.messageId)] : [],
          ),
          discarded,
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
  });

  it.effect("a running tool is not silence, so a long wait in the log ends nothing", () =>
    Effect.gen(function* () {
      const { opened, process } = yield* turnWithLog((id) => [waitLine(id)]);
      yield* process.emit(EXEC_CALL);
      yield* observe(opened, isCommandItem("running"));

      yield* TestClock.adjust(Duration.minutes(25));

      assert.strictEqual(terminals(opened.all).length, 0);
      assert.deepStrictEqual(process.signals(), []);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
