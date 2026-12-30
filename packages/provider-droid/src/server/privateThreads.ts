import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

/**
 * App threads that ran a private Droid turn, by thread id, in the server's state directory. A
 * restart reads it before the first spawn, so the thread's session never loads in a process
 * started without the privacy flags. Entries are never removed: privacy sticks to the thread.
 */
const fileName = "droid-private-threads.json";
const PrivateThreadsJson = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Literal(true)),
);
const decodeFile = Schema.decodeUnknownEffect(PrivateThreadsJson);
const encodeFile = Schema.encodeUnknownEffect(PrivateThreadsJson);
// The server owns this state directory. Serialize its read-modify-write operations in-process.
const writes = Semaphore.makeUnsafe(1);

const readAll = Effect.fn("DroidPrivateThreads.readAll")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const text = yield* fs.readFileString(path.join(stateDir, fileName)).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(Option.none<string>()),
    ),
  );
  return Option.isNone(text) ? {} : yield* decodeFile(text.value);
});

export const isPrivateThread = Effect.fn("DroidPrivateThreads.isPrivateThread")(function* (
  stateDir: string,
  threadId: string,
) {
  const threads = yield* readAll(stateDir);
  return Object.hasOwn(threads, threadId);
});

export const markPrivateThread = Effect.fn("DroidPrivateThreads.markPrivateThread")(
  function* (stateDir: string, threadId: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = path.join(stateDir, fileName);
    const read = yield* readAll(stateDir).pipe(Effect.result);
    if (Result.isSuccess(read) && Object.hasOwn(read.success, threadId)) return;
    if (Result.isFailure(read)) {
      // Kept beside the new file: the threads it listed still carry the mark on their provider threads.
      const timestamp = yield* Clock.currentTimeMillis;
      yield* fs.rename(filePath, `${filePath}.corrupt-${timestamp}`);
    }
    const threads = { ...(Result.isSuccess(read) ? read.success : {}), [threadId]: true as const };
    const temporary = yield* fs.makeTempFileScoped({
      directory: stateDir,
      prefix: ".droid-private-threads-",
    });
    yield* fs.writeFileString(temporary, `${yield* encodeFile(threads)}\n`);
    yield* fs.rename(temporary, filePath);
  },
  Effect.scoped,
  writes.withPermits(1),
);
