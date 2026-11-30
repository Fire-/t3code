import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Semaphore from "effect/Semaphore";

const ThreadIdentityName = Schema.String.check(
  Schema.isPattern(/^[^\p{Cc}\p{Zl}\p{Zp}]*$/u, {
    description: "a single line without control characters",
  }),
).pipe(
  Schema.decodeTo(
    Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(40)),
    SchemaTransformation.trim(),
  ),
);
const ThreadIdentityNote = Schema.String.check(Schema.isMaxLength(500));
export const ThreadIdentity = Schema.Struct({
  name: ThreadIdentityName,
  note: Schema.optional(ThreadIdentityNote),
});
export type ThreadIdentity = typeof ThreadIdentity.Type;

const IdentityFile = Schema.fromJsonString(Schema.Record(Schema.String, ThreadIdentity), {
  space: 2,
});
const decodeFile = Schema.decodeUnknownOption(IdentityFile);
const encodeFile = Schema.encodeEffect(IdentityFile);
const decodeIdentity = Schema.decodeUnknownEffect(ThreadIdentity);
const fileName = "thread-identities.json";
// The server owns this state directory. Serialize its read-modify-write operations in-process.
const writes = Semaphore.makeUnsafe(1);

const read = Effect.fn("ThreadIdentity.read")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const contents = yield* fs.readFileString(path.join(stateDir, fileName)).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed("{}"),
    ),
  );
  return new Map(Object.entries(Option.getOrElse(decodeFile(contents), () => ({}))));
});

export const get = Effect.fn("ThreadIdentity.get")(function* (stateDir: string, threadId: string) {
  return (yield* read(stateDir)).get(threadId);
});

const update = Effect.fn("ThreadIdentity.update")(
  function* (stateDir: string, threadId: string, identity: ThreadIdentity | undefined) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const entries = yield* read(stateDir);
    if (identity === undefined) {
      if (!entries.delete(threadId)) return;
    } else {
      entries.set(threadId, identity);
    }
    const temporary = yield* fs.makeTempFileScoped({
      directory: stateDir,
      prefix: ".thread-identities-",
    });
    const contents = yield* encodeFile(Object.fromEntries(entries));
    yield* fs.writeFileString(temporary, `${contents}\n`);
    yield* fs.rename(temporary, path.join(stateDir, fileName));
  },
  Effect.scoped,
  writes.withPermits(1),
);

export const set = Effect.fn("ThreadIdentity.set")(function* (
  stateDir: string,
  threadId: string,
  input: ThreadIdentity,
) {
  const identity = yield* decodeIdentity(input);
  yield* update(stateDir, threadId, identity);
  return identity;
});

export const clear = (stateDir: string, threadId: string) => update(stateDir, threadId, undefined);
