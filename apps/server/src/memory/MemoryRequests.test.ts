import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as MemoryRequests from "./MemoryRequests.ts";
import * as MemorySnapshots from "./MemorySnapshots.ts";
import * as MemoryStore from "./MemoryStore.ts";
import * as MemoryTimeline from "./MemoryTimeline.ts";

const live = ProjectId.make("live");
const removed = ProjectId.make("removed");
const gone = ProjectId.make("gone");

const seedProjects = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const id of [live, removed]) {
      yield* sql`INSERT INTO projection_projects ${sql.insert({
        project_id: id,
        title: `${id} title`,
        workspace_root: `/tmp/${id}`,
        scripts_json: "[]",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
        deleted_at: id === removed ? "2026-01-02T00:00:00.000Z" : null,
      })}`;
    }
  }),
);

const layer = MemorySnapshots.layer.pipe(
  Layer.provideMerge(MemoryTimeline.layer),
  Layer.provideMerge(MemoryStore.layer),
  Layer.provideMerge(Layer.mergeAll(ProjectStore.layer, ServerSettings.layerTest())),
  Layer.provideMerge(seedProjects),
  Layer.provideMerge(Sqlite.layerMemory),
  Layer.orDie,
);

const save = { projectId: null, text: "Prefers short replies", pinned: false } as const;
const secret = { ...save, text: "password=hunter2" } as const;

describe("MemoryRequests", () => {
  it.effect("lists facts with the names of projects that no longer exist", () =>
    Effect.gen(function* () {
      const memory = yield* MemoryRequests.make;
      for (const projectId of [null, live, removed, gone]) {
        yield* memory.saveFact({ ...save, projectId });
      }
      const [snapshot] = yield* memory.subscribeFacts().pipe(Stream.take(1), Stream.runCollect);
      assert.strictEqual(snapshot?.facts.length, 4);
      assert.isTrue(snapshot?.facts.every(({ createdBy }) => createdBy === "user"));
      assert.sameDeepMembers(
        [...(snapshot?.removedProjects ?? [])],
        [
          { projectId: removed, title: "removed title" },
          { projectId: gone, title: "" },
        ],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("saves a likely secret only once the user allows it", () =>
    Effect.gen(function* () {
      const memory = yield* MemoryRequests.make;
      const refused = yield* memory.saveFact(secret).pipe(Effect.flip);
      assert.strictEqual(refused.reason, "secret");
      assert.notInclude(refused.message, "hunter2");
      const fact = yield* memory.saveFact({ ...secret, allowSecret: true });
      assert.strictEqual(fact.text, secret.text);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("pins a fact that is added again as pinned, and edits in place", () =>
    Effect.gen(function* () {
      const memory = yield* MemoryRequests.make;
      const { id } = yield* memory.saveFact(save);
      const again = yield* memory.saveFact({ ...save, pinned: true });
      assert.deepStrictEqual([again.id, again.pinned], [id, true]);
      const moved = yield* memory.saveFact({ id, projectId: live, text: "Moved", pinned: false });
      assert.deepStrictEqual([moved.id, moved.scope, moved.projectId], [id, "project", live]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("previews what fits and names the facts that got a line", () =>
    Effect.gen(function* () {
      const memory = yield* MemoryRequests.make;
      const long = (index: number) => `${index} ${"x".repeat(170)}`;
      for (let index = 0; index < 5; index++) {
        yield* memory.saveFact({ ...save, text: long(index) });
      }
      const mine = yield* memory.saveFact({ ...save, projectId: live, text: "Only here" });
      const own = yield* memory.preview({ projectId: live });
      const bare = yield* memory.preview({ projectId: null });
      assert.include(own.factIds, mine.id);
      assert.notInclude(bare.factIds, mine.id);
      assert.isBelow(bare.factIds.length, 5);
      assert.include(own.block ?? "", "[project: live title]\n- F6: Only here");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("archives, restores and deletes, and says why it cannot", () =>
    Effect.gen(function* () {
      const memory = yield* MemoryRequests.make;
      const { id } = yield* memory.saveFact(save);
      assert.strictEqual(
        (yield* memory.setFactArchived({ id, archived: true })).status,
        "archived",
      );
      yield* memory.saveFact(save);
      const clash = yield* memory.setFactArchived({ id, archived: false }).pipe(Effect.flip);
      assert.strictEqual(clash.reason, "duplicate");
      yield* memory.deleteFact({ id, removeFromOpenThreads: false });
      const missing = yield* memory
        .deleteFact({ id, removeFromOpenThreads: false })
        .pipe(Effect.flip);
      assert.strictEqual(missing.reason, "not-found");
    }).pipe(Effect.provide(layer)),
  );
});
