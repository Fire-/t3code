import type { OrchestrationV2AppThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

/**
 * Links between threads kept beside the database, keyed by thread id. Each entry is open: a
 * write changes only its own key and keeps the rest, including keys a later version adds.
 */
const Entry = Schema.Struct({
  supervisor: Schema.optional(Schema.Struct({ threadId: ThreadId })),
});

const decodeEntry = Schema.decodeUnknownEffect(Entry);
const RawJson = Schema.fromJsonString(Schema.Unknown, { space: 2 });
const decodeRawJson = Schema.decodeUnknownEffect(RawJson);
const encodeRawJson = Schema.encodeUnknownEffect(RawJson);
const fileName = "thread-associations.json";
// The server owns this state directory. Serialize its read-modify-write operations in-process.
const writes = Semaphore.makeUnsafe(1);

/**
 * The thread that delegated this one, whose wakes and answers its pending requests get. A fork's
 * source thread is not one. Only a thread without one is woken about through its supervisor.
 */
export const delegatingParentOf = (thread: {
  readonly lineage: Pick<
    OrchestrationV2AppThreadLineage,
    "parentThreadId" | "relationshipToParent"
  >;
}) => (thread.lineage.relationshipToParent === "subagent" ? thread.lineage.parentThreadId : null);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readRaw = Effect.fn("ThreadAssociations.readRaw")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(stateDir, fileName);
  const contents = yield* fs.readFileString(filePath).pipe(
    Effect.map((text) => ({ found: true as const, text })),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed({ found: false as const }),
    ),
  );
  if (!contents.found) {
    return { status: "missing" as const, entries: new Map<string, unknown>() };
  }
  const parsed = yield* decodeRawJson(contents.text).pipe(
    Effect.map((value) => ({ ok: true as const, value })),
    Effect.catchTags({
      SchemaError: (error) =>
        Effect.logWarning("Ignoring invalid thread associations JSON file", {
          filePath,
          error: error.message,
        }).pipe(Effect.as({ ok: false as const })),
    }),
  );
  if (!parsed.ok) {
    return { status: "corrupt" as const, entries: new Map<string, unknown>() };
  }
  if (!isPlainObject(parsed.value)) {
    yield* Effect.logWarning("Ignoring non-object thread associations JSON file", { filePath });
    return { status: "corrupt" as const, entries: new Map<string, unknown>() };
  }
  return { status: "ok" as const, entries: new Map<string, unknown>(Object.entries(parsed.value)) };
});

export const supervisorOf = Effect.fn("ThreadAssociations.supervisorOf")(function* (
  stateDir: string,
  threadId: ThreadId,
) {
  const raw = yield* readRaw(stateDir);
  if (!raw.entries.has(threadId)) return undefined;
  return yield* decodeEntry(raw.entries.get(threadId)).pipe(
    Effect.map((entry) => entry.supervisor?.threadId),
    Effect.catchTags({
      SchemaError: (error) =>
        Effect.logWarning("Skipping invalid thread associations entry", {
          threadId,
          error: error.message,
        }).pipe(Effect.as(undefined)),
    }),
  );
});

/** `null` clears the thread's supervisor. */
export const setSupervisor = Effect.fn("ThreadAssociations.setSupervisor")(
  function* (stateDir: string, threadId: ThreadId, supervisorThreadId: ThreadId | null) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = path.join(stateDir, fileName);
    const raw = yield* readRaw(stateDir);
    const current = raw.entries.get(threadId);
    const entry = isPlainObject(current) ? { ...current } : {};
    if (supervisorThreadId === null) {
      if (raw.status === "corrupt" || !("supervisor" in entry)) return;
      delete entry.supervisor;
    } else {
      if (raw.status === "corrupt") {
        const timestamp = yield* Clock.currentTimeMillis;
        yield* fs.rename(filePath, `${filePath}.corrupt-${timestamp}`);
      }
      entry.supervisor = { threadId: supervisorThreadId };
    }
    if (Object.keys(entry).length === 0) raw.entries.delete(threadId);
    else raw.entries.set(threadId, entry);
    const temporary = yield* fs.makeTempFileScoped({
      directory: stateDir,
      prefix: ".thread-associations-",
    });
    const contents = yield* encodeRawJson(Object.fromEntries(raw.entries));
    yield* fs.writeFileString(temporary, `${contents}\n`);
    yield* fs.rename(temporary, filePath);
  },
  Effect.scoped,
  writes.withPermits(1),
);
