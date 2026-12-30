import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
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
const ThreadIdentityNote = Schema.String.check(
  Schema.isPattern(/^(?:[^\p{Cc}]|\n|\t)*$/u, {
    description: "text without control characters except newline and tab",
  }),
).pipe(Schema.decodeTo(Schema.Trimmed.check(Schema.isMaxLength(500)), SchemaTransformation.trim()));
export const ThreadIdentity = Schema.Struct({
  name: ThreadIdentityName,
  note: Schema.optional(ThreadIdentityNote),
});
export type ThreadIdentity = typeof ThreadIdentity.Type;

const decodeIdentity = Schema.decodeUnknownEffect(ThreadIdentity);
const RawJson = Schema.fromJsonString(Schema.Unknown, { space: 2 });
const decodeRawJson = Schema.decodeUnknownEffect(RawJson);
const encodeRawJson = Schema.encodeUnknownEffect(RawJson);
const fileName = "thread-identities.json";
// The server owns this state directory. Serialize its read-modify-write operations in-process.
const writes = Semaphore.makeUnsafe(1);

const normalize = (identity: ThreadIdentity): ThreadIdentity =>
  identity.note === undefined || identity.note === ""
    ? { name: identity.name }
    : { name: identity.name, note: identity.note };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readRaw = Effect.fn("ThreadIdentity.readRaw")(function* (stateDir: string) {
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
        Effect.logWarning("Ignoring invalid thread identities JSON file", {
          filePath,
          error: error.message,
        }).pipe(Effect.as({ ok: false as const })),
    }),
  );
  if (!parsed.ok) {
    return { status: "corrupt" as const, entries: new Map<string, unknown>() };
  }
  if (!isPlainObject(parsed.value)) {
    yield* Effect.logWarning("Ignoring non-object thread identities JSON file", { filePath });
    return { status: "corrupt" as const, entries: new Map<string, unknown>() };
  }
  return { status: "ok" as const, entries: new Map<string, unknown>(Object.entries(parsed.value)) };
});

export const get = Effect.fn("ThreadIdentity.get")(function* (stateDir: string, threadId: string) {
  const raw = yield* readRaw(stateDir);
  if (!raw.entries.has(threadId)) return undefined;
  return yield* decodeIdentity(raw.entries.get(threadId)).pipe(
    Effect.map(normalize),
    Effect.catchTags({
      SchemaError: (error) =>
        Effect.logWarning("Skipping invalid thread identity entry", {
          threadId,
          error: error.message,
        }).pipe(Effect.as(undefined)),
    }),
  );
});

const update = Effect.fn("ThreadIdentity.update")(
  function* (stateDir: string, threadId: string, identity: ThreadIdentity | undefined) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = path.join(stateDir, fileName);
    const raw = yield* readRaw(stateDir);
    if (identity === undefined) {
      if (raw.status === "corrupt" || !raw.entries.delete(threadId)) return;
    } else {
      if (raw.status === "corrupt") {
        const timestamp = yield* Clock.currentTimeMillis;
        yield* fs.rename(filePath, `${filePath}.corrupt-${timestamp}`);
      }
      raw.entries.set(threadId, identity);
    }
    const temporary = yield* fs.makeTempFileScoped({
      directory: stateDir,
      prefix: ".thread-identities-",
    });
    const contents = yield* encodeRawJson(Object.fromEntries(raw.entries));
    yield* fs.writeFileString(temporary, `${contents}\n`);
    yield* fs.rename(temporary, filePath);
  },
  Effect.scoped,
  writes.withPermits(1),
);

export const set = Effect.fn("ThreadIdentity.set")(function* (
  stateDir: string,
  threadId: string,
  input: ThreadIdentity,
) {
  const identity = normalize(yield* decodeIdentity(input));
  yield* update(stateDir, threadId, identity);
  return identity;
});

export const clear = (stateDir: string, threadId: string) => update(stateDir, threadId, undefined);
