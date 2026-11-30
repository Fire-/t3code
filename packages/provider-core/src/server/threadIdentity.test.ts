import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ThreadIdentity from "./threadIdentity.ts";

it.effect(
  "stores distinct thread identities across reads and clears only the requested thread",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      assert.isUndefined(yield* ThreadIdentity.get(dir, "a"));
      yield* Effect.all(
        [
          ThreadIdentity.set(dir, "a", { name: "  Lark  ", note: "Named together." }),
          ThreadIdentity.set(dir, "b", { name: "Wren" }),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(yield* ThreadIdentity.get(dir, "a"), {
        name: "Lark",
        note: "Named together.",
      });
      assert.deepEqual(yield* ThreadIdentity.get(dir, "b"), { name: "Wren" });
      yield* ThreadIdentity.clear(dir, "a");
      assert.isUndefined(yield* ThreadIdentity.get(dir, "a"));
      assert.deepEqual(yield* ThreadIdentity.get(dir, "b"), { name: "Wren" });
      assert.deepEqual(yield* fs.readDirectory(dir), ["thread-identities.json"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("treats malformed identity files as empty and replaces them on set", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    for (const contents of ["{", '{"a":{"name":123}}']) {
      yield* fs.writeFileString(path.join(dir, "thread-identities.json"), contents);
      assert.isUndefined(yield* ThreadIdentity.get(dir, "a"));
      yield* ThreadIdentity.set(dir, "a", { name: "Lark" });
      assert.deepEqual(yield* ThreadIdentity.get(dir, "a"), { name: "Lark" });
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("enforces the name and note bounds without changing a stored identity on rejection", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const identity = { name: "a".repeat(40), note: "b".repeat(500) };
    yield* ThreadIdentity.set(dir, "a", identity);
    for (const invalid of [
      { name: " " },
      { name: "a".repeat(41) },
      { name: "A\nB" },
      { name: "A\n" },
      { name: "A\u0085B" },
      { name: "A\u2028B" },
      { name: "A", note: "b".repeat(501) },
    ]) {
      assert.strictEqual(
        (yield* Effect.flip(ThreadIdentity.set(dir, "a", invalid)))._tag,
        "SchemaError",
      );
    }
    assert.deepEqual(yield* ThreadIdentity.get(dir, "a"), identity);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
