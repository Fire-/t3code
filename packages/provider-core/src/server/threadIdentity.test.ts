import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";

import * as ThreadIdentity from "./threadIdentity.ts";

const captureWarnings = (warnings: Array<unknown>) =>
  Logger.layer(
    [
      Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(message);
      }),
    ],
    { mergeWithExisting: false },
  );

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

it.effect(
  "skips invalid entries with a warning on read while keeping them verbatim on update",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const warnings: Array<unknown> = [];
      const filePath = path.join(dir, "thread-identities.json");
      const raw = {
        good: { name: "Lark", note: "Keep me." },
        bad: { name: 123 },
        future: { name: "Wren", extra: { version: 2 } },
      };
      yield* fs.writeFileString(filePath, `${JSON.stringify(raw, null, 2)}\n`);

      yield* Effect.gen(function* () {
        assert.deepEqual(yield* ThreadIdentity.get(dir, "good"), {
          name: "Lark",
          note: "Keep me.",
        });
        assert.isUndefined(yield* ThreadIdentity.get(dir, "bad"));
        assert.isAtLeast(warnings.length, 1);

        yield* ThreadIdentity.set(dir, "other", { name: "Robin" });
        const afterSet = JSON.parse(yield* fs.readFileString(filePath)) as Record<string, unknown>;
        assert.deepEqual(afterSet, {
          good: { name: "Lark", note: "Keep me." },
          bad: { name: 123 },
          future: { name: "Wren", extra: { version: 2 } },
          other: { name: "Robin" },
        });

        yield* ThreadIdentity.clear(dir, "bad");
        const afterClear = JSON.parse(yield* fs.readFileString(filePath)) as Record<
          string,
          unknown
        >;
        assert.deepEqual(afterClear, {
          good: { name: "Lark", note: "Keep me." },
          future: { name: "Wren", extra: { version: 2 } },
          other: { name: "Robin" },
        });
      }).pipe(Effect.provide(captureWarnings(warnings)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("warns on corrupt or non-object identity files and backs them up before writing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const contents of ["{", "[1, 2]", '"text"', "null"]) {
      const dir = yield* fs.makeTempDirectoryScoped();
      const warnings: Array<unknown> = [];
      const filePath = path.join(dir, "thread-identities.json");
      yield* fs.writeFileString(filePath, contents);

      yield* Effect.gen(function* () {
        assert.isUndefined(yield* ThreadIdentity.get(dir, "a"));
        assert.isAtLeast(warnings.length, 1);

        yield* ThreadIdentity.set(dir, "a", { name: "Lark" });
        assert.deepEqual(yield* ThreadIdentity.get(dir, "a"), { name: "Lark" });

        const files = yield* fs.readDirectory(dir);
        const backups = files.filter((entry) =>
          entry.startsWith("thread-identities.json.corrupt-"),
        );
        assert.strictEqual(backups.length, 1);
        assert.strictEqual(yield* fs.readFileString(path.join(dir, backups[0]!)), contents);
      }).pipe(Effect.provide(captureWarnings(warnings)));
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "trims notes, drops empty notes, allows newlines and tabs, and rejects other control characters",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const filePath = path.join(dir, "thread-identities.json");

      const saved = yield* ThreadIdentity.set(dir, "a", {
        name: "Lark",
        note: "  line one\n\tline two  ",
      });
      assert.deepEqual(saved, { name: "Lark", note: "line one\n\tline two" });
      assert.deepEqual(yield* ThreadIdentity.get(dir, "a"), {
        name: "Lark",
        note: "line one\n\tline two",
      });

      const emptyNote = yield* ThreadIdentity.set(dir, "b", { name: "Wren", note: "   \n\t  " });
      assert.deepEqual(emptyNote, { name: "Wren" });
      assert.isFalse("note" in emptyNote);
      const rawAfterEmpty = JSON.parse(yield* fs.readFileString(filePath)) as Record<
        string,
        Record<string, unknown>
      >;
      assert.deepEqual(rawAfterEmpty.b, { name: "Wren" });
      assert.isFalse("note" in rawAfterEmpty.b!);

      const zeroNote = yield* ThreadIdentity.set(dir, "c", { name: "Finch", note: "" });
      assert.deepEqual(zeroNote, { name: "Finch" });
      assert.isFalse("note" in zeroNote);

      const paddedMax = yield* ThreadIdentity.set(dir, "d", {
        name: "Robin",
        note: `  ${"b".repeat(500)}  `,
      });
      assert.deepEqual(paddedMax, { name: "Robin", note: "b".repeat(500) });

      for (const note of [
        "a\u0000b",
        "a\rb",
        "a\u001bb",
        "a\u007fb",
        "a\u0085b",
        `  ${"b".repeat(501)}  `,
      ]) {
        assert.strictEqual(
          (yield* Effect.flip(ThreadIdentity.set(dir, "a", { name: "Lark", note })))._tag,
          "SchemaError",
        );
      }

      // A pre-existing whitespace-only note on disk also reads back as absent.
      yield* fs.writeFileString(
        filePath,
        `${JSON.stringify({ e: { name: "Owl", note: "  " } })}\n`,
      );
      const fromDisk = yield* ThreadIdentity.get(dir, "e");
      assert.deepEqual(fromDisk, { name: "Owl" });
      assert.isFalse("note" in fromDisk!);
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
