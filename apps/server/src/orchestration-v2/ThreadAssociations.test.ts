import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";

import * as ThreadAssociations from "./ThreadAssociations.ts";

const a = ThreadId.make("thread:a");
const b = ThreadId.make("thread:b");
const lead = ThreadId.make("thread:lead");
const steward = ThreadId.make("thread:steward");

const captureWarnings = (warnings: Array<unknown>) =>
  Logger.layer(
    [
      Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(message);
      }),
    ],
    { mergeWithExisting: false },
  );

const readJson = (filePath: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(filePath)).pipe(
    Effect.map((text) => JSON.parse(text) as Record<string, unknown>),
  );

it.effect("sets and clears a supervisor per thread, keeping other association types", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const filePath = path.join(dir, "thread-associations.json");
    assert.isUndefined(yield* ThreadAssociations.supervisorOf(dir, a));
    yield* fs.writeFileString(
      filePath,
      `${JSON.stringify({ [a]: { reviewer: { threadId: "thread:reviewer" } } })}\n`,
    );

    yield* Effect.all(
      [
        ThreadAssociations.setSupervisor(dir, a, lead),
        ThreadAssociations.setSupervisor(dir, b, steward),
      ],
      { concurrency: "unbounded" },
    );
    assert.strictEqual(yield* ThreadAssociations.supervisorOf(dir, a), lead);
    assert.strictEqual(yield* ThreadAssociations.supervisorOf(dir, b), steward);
    assert.deepEqual(yield* readJson(filePath), {
      [a]: { reviewer: { threadId: "thread:reviewer" }, supervisor: { threadId: lead } },
      [b]: { supervisor: { threadId: steward } },
    });

    yield* ThreadAssociations.setSupervisor(dir, a, null);
    yield* ThreadAssociations.setSupervisor(dir, b, null);
    assert.isUndefined(yield* ThreadAssociations.supervisorOf(dir, a));
    assert.isUndefined(yield* ThreadAssociations.supervisorOf(dir, b));
    assert.deepEqual(yield* readJson(filePath), {
      [a]: { reviewer: { threadId: "thread:reviewer" } },
    });
    assert.deepEqual(yield* fs.readDirectory(dir), ["thread-associations.json"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "skips a bad entry with a warning and keeps it verbatim when another thread changes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const filePath = path.join(dir, "thread-associations.json");
      const raw = {
        [a]: { supervisor: { threadId: 5 } },
        [b]: "not an entry",
        [lead]: { supervisor: { threadId: steward } },
      };
      yield* fs.writeFileString(filePath, `${JSON.stringify(raw, null, 2)}\n`);
      const warnings: Array<unknown> = [];

      yield* Effect.gen(function* () {
        assert.isUndefined(yield* ThreadAssociations.supervisorOf(dir, a));
        assert.isUndefined(yield* ThreadAssociations.supervisorOf(dir, b));
        assert.isAtLeast(warnings.length, 2);
        assert.strictEqual(yield* ThreadAssociations.supervisorOf(dir, lead), steward);

        yield* ThreadAssociations.setSupervisor(dir, steward, lead);
        assert.deepEqual(yield* readJson(filePath), {
          ...raw,
          [steward]: { supervisor: { threadId: lead } },
        });

        // Setting over a bad entry replaces it.
        yield* ThreadAssociations.setSupervisor(dir, b, lead);
        assert.strictEqual(yield* ThreadAssociations.supervisorOf(dir, b), lead);
      }).pipe(Effect.provide(captureWarnings(warnings)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("warns on a corrupt or non-object file and moves it aside before writing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const contents of ["{", "[1, 2]", '"text"', "null"]) {
      const dir = yield* fs.makeTempDirectoryScoped();
      const filePath = path.join(dir, "thread-associations.json");
      yield* fs.writeFileString(filePath, contents);
      const warnings: Array<unknown> = [];

      yield* Effect.gen(function* () {
        assert.isUndefined(yield* ThreadAssociations.supervisorOf(dir, a));
        assert.isAtLeast(warnings.length, 1);

        // Clearing has nothing to clear, so the corrupt file stays where it is.
        yield* ThreadAssociations.setSupervisor(dir, a, null);
        assert.deepEqual(yield* fs.readDirectory(dir), ["thread-associations.json"]);

        yield* ThreadAssociations.setSupervisor(dir, a, lead);
        assert.strictEqual(yield* ThreadAssociations.supervisorOf(dir, a), lead);
        const backups = (yield* fs.readDirectory(dir)).filter((entry) =>
          entry.startsWith("thread-associations.json.corrupt-"),
        );
        assert.strictEqual(backups.length, 1);
        assert.strictEqual(yield* fs.readFileString(path.join(dir, backups[0]!)), contents);
      }).pipe(Effect.provide(captureWarnings(warnings)));
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
