import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ThreadAssociations from "./ThreadAssociations.ts";

it.effect("reads the valid supervisors of an associations file, and none from a broken one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const filePath = path.join(dir, "thread-associations.json");
    assert.deepEqual(yield* ThreadAssociations.storedSupervisors(dir), []);

    yield* fs.writeFileString(
      filePath,
      `{"thread:a":{"supervisor":{"threadId":"thread:lead"}},"thread:b":{"supervisor":{"threadId":5}},"thread:c":"not an entry","thread:d":{"reviewer":{}}}`,
    );
    assert.deepEqual(yield* ThreadAssociations.storedSupervisors(dir), [
      { threadId: "thread:a", supervisorThreadId: "thread:lead" },
    ]);

    for (const contents of ["{", "[1, 2]", "null"]) {
      yield* fs.writeFileString(filePath, contents);
      assert.deepEqual(yield* ThreadAssociations.storedSupervisors(dir), []);
      assert.strictEqual(yield* fs.readFileString(filePath), contents);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
