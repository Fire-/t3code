import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as MemoryStore from "./MemoryStore.ts";
import * as MemoryTimeline from "./MemoryTimeline.ts";
import { completedParents, topRanges } from "./timelineTree.ts";

const project = ProjectId.make("project");
const other = ProjectId.make("other");

const layer = MemoryTimeline.layer.pipe(
  Layer.provideMerge(MemoryStore.layer),
  Layer.provideMerge(Layer.merge(ProjectStore.layer, ServerSettings.layerTest())),
  Layer.provideMerge(Sqlite.layerMemory),
);

const saveThread = Effect.fnUntraced(function* (id: string, projectId = project) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
    thread_id: id,
    project_id: projectId,
    title: id,
    default_provider: "codex",
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_at: "2026-11-01T00:00:00.000Z",
    updated_at: "2026-11-01T00:00:00.000Z",
    payload_json: "{}",
  })}`;
});

const deleteThread = Effect.fnUntraced(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;
  const timeline = yield* MemoryTimeline.MemoryTimeline;
  yield* sql`
    UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-12-01T00:00:00.000Z'
    WHERE thread_id = ${id}
  `;
  yield* timeline.forgetDeletedThreads();
});

/** One leaf per thread, on the day of November its number says. */
const addThreads = Effect.fnUntraced(function* (days: ReadonlyArray<number>, projectId = project) {
  const timeline = yield* MemoryTimeline.MemoryTimeline;
  for (const day of days) {
    const threadId = ThreadId.make(`${projectId}-${day}`);
    const date = `2026-11-${String(day).padStart(2, "0")}`;
    yield* saveThread(threadId, projectId);
    yield* timeline.follow({ threadId, projectId, coveredThrough: 0 });
    const added = yield* timeline.addLeaf({
      threadId,
      projectId,
      coveredThrough: 0,
      firstRun: 1,
      lastRun: 2,
      text: `day ${day}`,
      firstDate: date,
      lastDate: date,
      endedAt: `${date}T12:00:00.000Z`,
      writtenBy: "test",
    });
    assert.isTrue(added);
  }
});

/** Merges by joining both texts until nothing is ready. Returns each pair it was given. */
const mergeAll = Effect.gen(function* () {
  const timeline = yield* MemoryTimeline.MemoryTimeline;
  const seen: Array<string> = [];
  while (true) {
    const merge = yield* timeline.nextMerge([project]);
    if (merge === undefined) return seen;
    const kept = merge.halves.filter((half) => half !== null);
    seen.push(merge.halves.map((half) => half ?? "-").join(" | "));
    yield* timeline.finishMerge(merge, {
      text: kept.length === 0 ? null : kept.join("+"),
      writtenBy: "test",
    });
  }
});

const topOf = (projectId = project) =>
  MemoryTimeline.MemoryTimeline.pipe(
    Effect.flatMap((timeline) => timeline.top(projectId)),
    Effect.map((nodes) =>
      nodes.map(({ start, span, state, text }) => `N${start}+${span} ${text ?? state}`),
    ),
  );

describe("timelineTree", () => {
  it("completes a parent with its last leaf and covers the rest with the fewest nodes", () => {
    assert.deepStrictEqual(completedParents(0), []);
    assert.deepStrictEqual(completedParents(6), []);
    assert.deepStrictEqual(completedParents(11), [
      { start: 10, span: 2 },
      { start: 8, span: 4 },
    ]);
    assert.deepStrictEqual(topRanges(0), []);
    assert.deepStrictEqual(topRanges(25), [
      { start: 0, span: 16 },
      { start: 16, span: 8 },
      { start: 24, span: 1 },
    ]);
  });
});

describe("MemoryTimeline", () => {
  it.effect("builds parents from the smallest up, with the dates of both halves", () =>
    Effect.gen(function* () {
      const timeline = yield* MemoryTimeline.MemoryTimeline;
      // A long thread can end after one that started later, so dates are not in leaf order.
      yield* addThreads([5, 9, 3, 7, 8]);
      assert.deepStrictEqual(yield* topOf(), ["N0+4 pending", "N4+1 day 8"]);
      assert.deepStrictEqual(yield* mergeAll, [
        "day 5 | day 9",
        "day 3 | day 7",
        "day 5+day 9 | day 3+day 7",
      ]);
      const root = yield* timeline.expand({ projectIds: [project], start: 0, span: 4 });
      assert.deepInclude(root?.node, {
        text: "day 5+day 9+day 3+day 7",
        firstDate: "2026-11-03",
        lastDate: "2026-11-09",
      });
      assert.deepStrictEqual(
        root?.children.map(({ text }) => text),
        ["day 5+day 9", "day 3+day 7"],
      );
      const leaf = yield* timeline.expand({ projectIds: [project], start: 4, span: 1 });
      assert.deepStrictEqual(leaf?.children, []);
      assert.deepInclude(leaf?.node, {
        threadId: ThreadId.make("project-8"),
        firstRun: 1,
        lastRun: 2,
      });
      assert.isUndefined(yield* timeline.expand({ projectIds: [project], start: 4, span: 2 }));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("rebuilds every parent above a deleted thread without its words", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* addThreads([1, 2, 3, 4, 5, 6, 7, 8]);
      yield* mergeAll;
      yield* deleteThread("project-3");
      const mentions = yield* sql`SELECT 1 FROM memory_node WHERE text LIKE '%day 3%'`;
      assert.strictEqual(mentions.length, 0);
      // The untouched halves are not written again.
      assert.deepStrictEqual(yield* mergeAll, [
        "- | day 4",
        "day 1+day 2 | day 4",
        "day 1+day 2+day 4 | day 5+day 6+day 7+day 8",
      ]);
      yield* deleteThread("project-4");
      assert.include(yield* mergeAll, "- | -");
      assert.deepStrictEqual(yield* topOf(), ["N0+8 day 1+day 2+day 5+day 6+day 7+day 8"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("drops a merge whose half was deleted while it was being written", () =>
    Effect.gen(function* () {
      const timeline = yield* MemoryTimeline.MemoryTimeline;
      yield* addThreads([1, 2]);
      const merge = yield* timeline.nextMerge([project]);
      yield* timeline.deleteLeaf(project, 0);
      yield* timeline.finishMerge(merge!, { text: "day 1 and day 2", writtenBy: "test" });
      assert.deepStrictEqual(yield* topOf(), ["N0+2 pending"]);
      assert.deepStrictEqual(yield* mergeAll, ["- | day 2"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("saves no leaf for a deleted thread or for runs already covered", () =>
    Effect.gen(function* () {
      const timeline = yield* MemoryTimeline.MemoryTimeline;
      yield* saveThread("gone");
      yield* saveThread("kept");
      const add = (id: string, coveredThrough: number) =>
        timeline.addLeaf({
          threadId: ThreadId.make(id),
          projectId: project,
          coveredThrough,
          firstRun: 1,
          lastRun: 1,
          text: id,
          firstDate: "2026-11-01",
          lastDate: "2026-11-01",
          endedAt: "2026-11-01T12:00:00.000Z",
          writtenBy: "test",
        });
      for (const id of ["gone", "kept"]) {
        yield* timeline.follow({
          threadId: ThreadId.make(id),
          projectId: project,
          coveredThrough: 0,
        });
      }
      yield* deleteThread("gone");
      assert.isFalse(yield* add("gone", 0));
      assert.isTrue(yield* add("kept", 0));
      assert.isFalse(yield* add("kept", 0));
      assert.deepStrictEqual(yield* topOf(), ["N0+1 kept"]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("clears one project and never reuses its numbers", () =>
    Effect.gen(function* () {
      const timeline = yield* MemoryTimeline.MemoryTimeline;
      yield* addThreads([1, 2, 3]);
      yield* addThreads([1], other);
      yield* timeline.clear(project);
      assert.deepStrictEqual(yield* topOf(), []);
      assert.deepStrictEqual(yield* topOf(other), ["N0+1 day 1"]);
      yield* addThreads([4]);
      yield* mergeAll;
      assert.deepStrictEqual(yield* topOf(), ["N0+4 day 4"]);
      const latest = yield* timeline.latestLeaves([other, project]);
      assert.deepStrictEqual(
        latest.map(({ projectId, start }) => `${projectId} N${start}`),
        ["project N3", "other N0"],
      );
    }).pipe(Effect.provide(layer)),
  );
});
