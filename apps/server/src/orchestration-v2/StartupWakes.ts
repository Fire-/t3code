import {
  CommandId,
  MessageId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import packageJson from "../../package.json" with { type: "json" };
import * as Orchestrator from "./Orchestrator.ts";
import { ProjectionStoreThreadNotFoundError } from "./ProjectionStore.ts";
import { neverStarted } from "./RestartBackgroundNote.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

export const NOTE_MAX_LENGTH = 1_000;
const MAX_ATTEMPTS = 5;
const CONTINUATION_WAIT = "2 minutes";

const StartupWake = Schema.Struct({
  /** New on every arm, so a boot never updates or removes a newer one. */
  id: TrimmedNonEmptyString,
  armedAt: Schema.DateTimeUtcFromString,
  note: Schema.optional(Schema.String.check(Schema.isMaxLength(NOTE_MAX_LENGTH))),
  /** The last message a boot sent; 0 until one does. */
  attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type StartupWake = typeof StartupWake.Type;

interface SavedWake {
  readonly threadId: ThreadId;
  readonly wake: StartupWake;
}

interface Boot {
  readonly stateDir: string;
  readonly startedAt: DateTime.Utc;
}

const decodeWake = Schema.decodeUnknownEffect(StartupWake);
const encodeWake = Schema.encodeEffect(StartupWake);
const RawJson = Schema.fromJsonString(Schema.Unknown, { space: 2 });
const decodeRawJson = Schema.decodeUnknownEffect(RawJson);
const encodeRawJson = Schema.encodeUnknownEffect(RawJson);
const isThreadNotFound = Schema.is(ProjectionStoreThreadNotFoundError);
const fileName = "startup-wakes.json";
// The server owns this state directory, so in-process serialization covers every writer.
const writes = Semaphore.makeUnsafe(1);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readRaw = Effect.fn("StartupWakes.readRaw")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(stateDir, fileName);
  const contents = yield* fs.readFileString(filePath).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeedNone,
    ),
  );
  if (Option.isNone(contents)) {
    return { filePath, corrupt: false, entries: new Map<string, unknown>() };
  }
  const parsed = yield* decodeRawJson(contents.value).pipe(Effect.option);
  if (Option.isNone(parsed) || !isPlainObject(parsed.value)) {
    yield* Effect.logWarning("Ignoring an invalid startup wakes file", { filePath });
    return { filePath, corrupt: true, entries: new Map<string, unknown>() };
  }
  return { filePath, corrupt: false, entries: new Map(Object.entries(parsed.value)) };
});

const writeRaw = Effect.fn("StartupWakes.writeRaw")(function* (
  filePath: string,
  entries: ReadonlyMap<string, unknown>,
) {
  const contents = yield* encodeRawJson(Object.fromEntries(entries));
  yield* writeFileStringAtomically({ filePath, contents: `${contents}\n` });
});

const readWake = Effect.fn("StartupWakes.readWake")(function* (
  entries: ReadonlyMap<string, unknown>,
  threadId: string,
) {
  if (!entries.has(threadId)) return undefined;
  return yield* decodeWake(entries.get(threadId)).pipe(
    Effect.catchTags({
      SchemaError: (error) =>
        Effect.logWarning("Skipping an invalid startup wake", {
          threadId,
          error: error.message,
        }).pipe(Effect.as(undefined)),
    }),
  );
});

export const list = Effect.fn("StartupWakes.list")(function* (stateDir: string) {
  const { entries } = yield* readRaw(stateDir);
  const wakes: Array<SavedWake> = [];
  for (const key of entries.keys()) {
    const wake = yield* readWake(entries, key);
    if (wake !== undefined) wakes.push({ threadId: ThreadId.make(key), wake });
  }
  return wakes;
});

export const status = Effect.fn("StartupWakes.status")(function* (
  stateDir: string,
  threadId: ThreadId,
) {
  const { entries } = yield* readRaw(stateDir);
  return yield* readWake(entries, threadId);
});

/** Replaces the thread's earlier wake. Returns once the file is saved. */
export const arm = Effect.fn("StartupWakes.arm")(function* (
  stateDir: string,
  threadId: ThreadId,
  note: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const { filePath, corrupt, entries } = yield* readRaw(stateDir);
  const armedAt = yield* DateTime.now;
  const wake: StartupWake = {
    id: yield* randomUuidV4,
    armedAt,
    ...(note === undefined || note.trim() === "" ? {} : { note }),
    attempt: 0,
  };
  if (corrupt) {
    yield* fs.rename(filePath, `${filePath}.corrupt-${DateTime.toEpochMillis(armedAt)}`);
  }
  entries.set(threadId, yield* encodeWake(wake));
  yield* writeRaw(filePath, entries);
  return wake;
}, writes.withPermits(1));

export const cancel = Effect.fn("StartupWakes.cancel")(function* (
  stateDir: string,
  threadId: ThreadId,
) {
  const { filePath, entries } = yield* readRaw(stateDir);
  if (entries.delete(threadId)) yield* writeRaw(filePath, entries);
  return undefined;
}, writes.withPermits(1));

/** False when the wake was cancelled or armed again since the boot read it. */
const saveAttempt = Effect.fn("StartupWakes.saveAttempt")(function* (
  stateDir: string,
  threadId: ThreadId,
  wakeId: string,
  attempt: number,
) {
  const { filePath, entries } = yield* readRaw(stateDir);
  const wake = yield* readWake(entries, threadId);
  if (wake?.id !== wakeId) return false;
  if (wake.attempt !== attempt) {
    entries.set(threadId, yield* encodeWake({ ...wake, attempt }));
    yield* writeRaw(filePath, entries);
  }
  return true;
}, writes.withPermits(1));

export const removeIfUnchanged = Effect.fn("StartupWakes.removeIfUnchanged")(function* (
  stateDir: string,
  threadId: ThreadId,
  wakeId: string,
) {
  const { filePath, entries } = yield* readRaw(stateDir);
  const wake = yield* readWake(entries, threadId);
  if (wake?.id !== wakeId) return;
  entries.delete(threadId);
  yield* writeRaw(filePath, entries);
}, writes.withPermits(1));

const messageIdFor = (wake: StartupWake, attempt: number) =>
  MessageId.make(`message:startup-wake:${wake.id}:${attempt}`);

const wakeText = (startedAt: DateTime.Utc, wake: StartupWake) =>
  [
    `The T3 server started at ${DateTime.formatIso(startedAt)} (version ${packageJson.version}). You asked at ${DateTime.formatIso(wake.armedAt)} to be woken at the next start.`,
    ...(wake.note === undefined ? [] : [`Your note: ${wake.note}`]),
    "A start does not prove that a deploy landed. Check the running build before you rely on it.",
  ].join("\n");

const send = Effect.fn("StartupWakes.send")(function* (
  boot: Boot,
  { threadId, wake }: SavedWake,
  attempt: number,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  // Saved before the message, so a crash between the two resends the same ids.
  if (!(yield* saveAttempt(boot.stateDir, threadId, wake.id, attempt))) return;
  const text = wakeText(boot.startedAt, wake);
  yield* threads.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make(`command:startup-wake:${wake.id}:${attempt}`),
    threadId,
    messageId: messageIdFor(wake, attempt),
    text,
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary: "T3 Code started",
      detail: text,
    },
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    creationSource: "server",
  });
  yield* Effect.logInfo("Sent a startup wake", { threadId, attempt });
});

/**
 * A wake that runs first makes a pending restart continuation skip itself, so the continuation
 * goes first. Recovery continues the latest run that ever started.
 */
const awaitRestartContinuation = Effect.fn("StartupWakes.awaitRestartContinuation")(function* (
  threadId: ThreadId,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
  const latest = runs.reduce<OrchestrationV2Run | undefined>(
    (found, run) =>
      run.status !== "queued" &&
      !neverStarted(run) &&
      (found === undefined || runRanAfter(run, found))
        ? run
        : found,
    undefined,
  );
  if (latest === undefined) return;
  yield* orchestrator
    .awaitRestartContinuation(latest)
    .pipe(Effect.timeoutOption(CONTINUATION_WAIT));
});

const deliver = Effect.fn("StartupWakes.deliver")(
  function* (boot: Boot, saved: SavedWake) {
    const { threadId, wake } = saved;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const drop = Effect.fnUntraced(function* (reason: string) {
      yield* removeIfUnchanged(boot.stateDir, threadId, wake.id);
      yield* Effect.logWarning("Dropped a startup wake", { threadId, reason });
    });

    yield* awaitRestartContinuation(threadId);
    const { thread, messages, runs } = yield* threads.getThreadRecords(
      threadId,
      ["messages", "runs"],
      { messageIds: [messageIdFor(wake, wake.attempt)] },
    );
    if (thread.deletedAt !== null) return yield* drop("thread-deleted");
    if (thread.archivedAt !== null) return yield* drop("thread-archived");
    if (thread.handoff?.state === "departed") return yield* drop("thread-moved");

    const message = messages.find(({ id }) => id === messageIdFor(wake, wake.attempt));
    let attempt = Math.max(wake.attempt, 1);
    if (message !== undefined) {
      const run = runs.find(({ id }) => id === message.runId);
      if (run !== undefined && run.startedAt !== null) {
        return yield* removeIfUnchanged(boot.stateDir, threadId, wake.id);
      }
      // Already on its way in this process, such as after the user released a held queue.
      if (run !== undefined && ["preparing", "starting", "running", "waiting"].includes(run.status))
        return;
      attempt = wake.attempt + 1;
      if (attempt > MAX_ATTEMPTS) return yield* drop("attempts-exhausted");
      if (run?.status === "queued") {
        yield* threads.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`command:startup-wake-cancel:${wake.id}:${wake.attempt}`),
          threadId,
          runId: run.id,
        });
      }
    }

    const next = yield* Ref.make(attempt);
    yield* Ref.get(next).pipe(
      Effect.flatMap((current) =>
        current > MAX_ATTEMPTS ? drop("attempts-exhausted") : send(boot, saved, current),
      ),
      // A recorded rejection answers every retry of its command id, and proves no message exists.
      Effect.tapError((error) =>
        error._tag === "OrchestratorCommandPreviouslyRejectedError"
          ? Ref.update(next, (current) => current + 1)
          : Effect.void,
      ),
      Effect.retry({
        schedule: Schedule.exponential("1 second"),
        times: 3,
        while: (error) =>
          error._tag !== "ThreadManagementProviderInstanceDisabledError" &&
          error._tag !== "OrchestratorRuntimeModeAboveCeilingError" &&
          error._tag !== "OrchestratorThreadMovedError",
      }),
    );
  },
  (effect, boot, { threadId, wake }) =>
    effect.pipe(
      Effect.catchTags({
        OrchestratorProjectionError: (error) =>
          isThreadNotFound(error.cause)
            ? removeIfUnchanged(boot.stateDir, threadId, wake.id)
            : Effect.fail(error),
      }),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Keeping a startup wake for the next start", { threadId, cause }),
      ),
    ),
);

/** Each thread waits on its own, so a slow one delays no other. */
export const deliverAll = Effect.fn("StartupWakes.deliverAll")(function* (
  boot: Boot & { readonly wakes: ReadonlyArray<SavedWake> },
) {
  yield* Effect.forEach(boot.wakes, (saved) => deliver(boot, saved), {
    concurrency: "unbounded",
    discard: true,
  });
});
