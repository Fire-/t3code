import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as MemoryRuntimePolicy from "./MemoryRuntimePolicy.ts";
import * as MemorySnapshots from "./MemorySnapshots.ts";
import * as MemoryStore from "./MemoryStore.ts";
import * as MemoryTimeline from "./MemoryTimeline.ts";

const project = ProjectId.make("project");
const other = ProjectId.make("other");
const created = "1969-12-31T00:00:00.000Z";

const seedProjects = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const id of [project, other]) {
      yield* sql`INSERT INTO projection_projects ${sql.insert({
        project_id: id,
        title: `Title of ${id}`,
        workspace_root: `/tmp/${id}`,
        scripts_json: "[]",
        created_at: created,
        updated_at: created,
      })}`;
    }
  }),
);

const layer = MemorySnapshots.layer.pipe(
  Layer.provideMerge(MemoryTimeline.layer),
  Layer.provideMerge(MemoryStore.layer),
  Layer.provideMerge(Layer.merge(ProjectStore.layer, ServerSettings.layerTest())),
  Layer.provideMerge(seedProjects),
  Layer.provideMerge(Sqlite.layerMemory),
);

const basePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/work",
});
const basePolicyLayer = Layer.succeed(RuntimePolicy.RuntimePolicyV2, {
  resolve: () => Effect.succeed(basePolicy),
});

const makeThread = (
  id: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread => {
  const threadId = ThreadId.make(id);
  const now = DateTime.makeUnsafe(created);
  const providerInstanceId = ProviderInstanceId.make("codex");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: project,
    title: id,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5.5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
};

const childOf = (
  parent: OrchestrationV2AppThread,
  relationshipToParent: "fork" | "subagent",
  extra: Partial<OrchestrationV2AppThread["lineage"]> = {},
) => ({
  lineage: {
    parentThreadId: parent.id,
    relationshipToParent,
    rootThreadId: parent.lineage.rootThreadId,
    ...extra,
  },
});

/** Stores the thread as the projection would, with the fields the snapshot queries read. */
const saveThread = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT OR REPLACE INTO orchestration_v2_projection_threads ${sql.insert({
    thread_id: thread.id,
    project_id: thread.projectId,
    title: thread.title,
    default_provider: "codex",
    runtime_mode: thread.runtimeMode,
    interaction_mode: thread.interactionMode,
    created_at: created,
    updated_at: created,
    payload_json: JSON.stringify({ lineage: thread.lineage, guestShare: thread.guestShare }),
  })}`;
  return thread;
});

const saveProviderTurn = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO orchestration_v2_projection_provider_turns ${sql.insert({
    provider_turn_id: `turn:${thread.id}`,
    thread_id: thread.id,
    provider_thread_id: `provider:${thread.id}`,
    node_id: `node:${thread.id}`,
    ordinal: 1,
    status: "completed",
    payload_json: "{}",
  })}`;
});

const guestShare = {
  id: "share" as never,
  host: "guest.example",
  createdAt: created,
  expiresAt: "1970-01-02T00:00:00.000Z",
  guestName: null,
  messages: [],
};

const forThread = (thread: OrchestrationV2AppThread) =>
  MemorySnapshots.MemorySnapshots.pipe(Effect.flatMap((service) => service.forThread(thread)));

const reasonOf = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ status: string; reason: string }>`
    SELECT status, reason FROM memory_snapshot WHERE thread_id = ${thread.id}
  `;
  return row === undefined ? undefined : `${row.status}: ${row.reason}`;
});

const addFact = (home: ProjectId | null, text: string) =>
  MemoryStore.MemoryStore.pipe(
    Effect.flatMap((store) => store.addFact({ home, text, createdBy: "user" })),
  );

const setMode = (agentMemory: "off" | "facts" | "full") =>
  ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((settings) =>
      settings.updateSettings({ projectSettingsOverrides: { [project]: { agentMemory } } }),
    ),
  );

describe("MemorySnapshots", () => {
  it.effect("freezes a new thread's block, whatever changes afterwards", () =>
    Effect.gen(function* () {
      yield* addFact(null, "Everywhere");
      yield* addFact(project, "Here");
      yield* addFact(other, "Elsewhere");
      const thread = makeThread("new");
      const first = yield* forThread(thread);
      assert.include(first, "- F1: Everywhere");
      assert.include(first, "[project: Title of project]\n- F2: Here");
      assert.notInclude(first, "Elsewhere");
      assert.strictEqual(yield* reasonOf(thread), "frozen: new-thread");

      yield* TestClock.adjust("400 days");
      assert.strictEqual(yield* forThread(makeThread("same memory, later")), first);

      yield* addFact(project, "Newer");
      yield* saveProviderTurn(thread);
      yield* setMode("off");
      assert.strictEqual(yield* forThread(thread), first);
      assert.isUndefined(yield* forThread(makeThread("after off")));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("gives two callers at once the same block", () =>
    Effect.gen(function* () {
      const thread = makeThread("raced");
      const race = Effect.all(
        [forThread(thread), Effect.andThen(addFact(null, "Late"), forThread(thread))],
        { concurrency: 2 },
      );
      const [left, right] = yield* race;
      assert.isDefined(left);
      assert.strictEqual(left, right);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("leaves memory out of threads that must not have it", () =>
    Effect.gen(function* () {
      const linkOrigin = { sessionId: "session", label: "Laptop" };
      const linked = makeThread("linked", { linkOrigin });
      const delegated = makeThread("delegated", {
        delegatedFrom: {
          environmentId: EnvironmentId.make("env"),
          threadId: ThreadId.make("remote"),
          title: "Remote",
        },
      });
      const shared = yield* saveThread(makeThread("shared", { guestShare }));
      const imported = makeThread("imported", { historyOrigin: "v1_import" });
      const running = makeThread("running");
      yield* saveProviderTurn(running);
      const expected = [
        [linked, "omitted: linked"],
        [delegated, "omitted: linked"],
        [shared, "omitted: guest-share"],
        [imported, "omitted: existing-thread"],
        [running, "omitted: existing-thread"],
      ] as const;
      for (const [thread, reason] of expected) {
        assert.isUndefined(yield* forThread(thread));
        assert.strictEqual(yield* reasonOf(thread), reason);
      }
      yield* setMode("off");
      const off = makeThread("off");
      assert.isUndefined(yield* forThread(off));
      assert.strictEqual(yield* reasonOf(off), "omitted: disabled");
      // An answer already stored outlives the setting.
      yield* setMode("full");
      assert.isUndefined(yield* forThread(off));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("ignores a guest share that has expired", () =>
    Effect.gen(function* () {
      const shared = yield* saveThread(makeThread("shared", { guestShare }));
      yield* TestClock.adjust("2 days");
      assert.isDefined(yield* forThread(shared));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("gives forks, side chats and subagents their parent's block", () =>
    Effect.gen(function* () {
      const parent = yield* saveThread(makeThread("parent"));
      const block = yield* forThread(parent);
      yield* addFact(null, "Saved after the parent started");
      const children = [
        makeThread("fork", childOf(parent, "fork")),
        makeThread("side chat", childOf(parent, "fork", { sideChat: true })),
        makeThread("subagent", childOf(parent, "subagent")),
      ];
      for (const child of children) assert.strictEqual(yield* forThread(child), block, child.title);

      const elsewhere = makeThread("subagent elsewhere", {
        ...childOf(parent, "subagent"),
        projectId: other,
      });
      assert.include(yield* forThread(elsewhere), "Saved after the parent started");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("treats a fork of an old thread as old, but gives its new subagent a block", () =>
    Effect.gen(function* () {
      const parent = yield* saveThread(makeThread("old"));
      const early = makeThread("early fork", childOf(parent, "fork"));
      assert.isUndefined(yield* forThread(early));
      assert.strictEqual(yield* reasonOf(early), "omitted: existing-thread");

      yield* saveProviderTurn(parent);
      assert.isUndefined(yield* forThread(parent));
      assert.isDefined(yield* forThread(makeThread("subagent", childOf(parent, "subagent"))));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps memory from a subagent that answers to a shared or linked thread", () =>
    Effect.gen(function* () {
      const linkOrigin = { sessionId: "session", label: "Laptop" };
      const linked = makeThread("linked", { linkOrigin });
      yield* forThread(linked);
      assert.isUndefined(yield* forThread(makeThread("helper", childOf(linked, "subagent"))));

      // Shared only after its parent started without a block of its own.
      const old = yield* saveThread(makeThread("old"));
      yield* saveProviderTurn(old);
      yield* forThread(old);
      yield* saveThread({ ...old, guestShare });
      const middle = yield* saveThread(makeThread("middle", childOf(old, "subagent")));
      const nested = yield* saveThread(makeThread("nested", childOf(middle, "subagent")));
      assert.isUndefined(yield* forThread(nested));
      assert.strictEqual(yield* reasonOf(nested), "omitted: guest-share");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("starts the turn without memory when the database fails", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE memory_snapshot`;
      assert.isUndefined(yield* forThread(makeThread("new")));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("removes a deleted fact from open threads only when asked", () =>
    Effect.gen(function* () {
      const store = yield* MemoryStore.MemoryStore;
      const v1 = yield* addFact(project, "Leaked value");
      const kept = yield* addFact(project, "Kept value");
      const before = makeThread("before");
      const original = yield* forThread(before);
      const v2 = yield* store.replaceFact({
        id: v1.id,
        text: "Newer value",
        projectId: project,
        createdBy: "user",
      });
      const unrelated = makeThread("unrelated", { projectId: other });
      const untouched = yield* forThread(unrelated);

      yield* store.deleteFact({ id: kept.id, removeFromOpenThreads: false });
      assert.strictEqual(yield* forThread(before), original);

      // The open thread holds the older version, which goes with its replacement.
      yield* store.deleteFact({ id: v2.id, removeFromOpenThreads: true });
      assert.strictEqual(
        yield* forThread(before),
        original?.replace("- F1: Leaked value", "- F1: [removed]"),
      );
      assert.strictEqual(yield* forThread(unrelated), untouched);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("sends the block to a turn but not to a call that only looks up a folder", () =>
    Effect.gen(function* () {
      yield* addFact(project, "Here");
      const thread = makeThread("policy");
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const input = { thread, modelSelection: thread.modelSelection };
      assert.deepEqual(yield* policy.resolve({ ...input, includeWorkspace: false }), basePolicy);
      assert.isUndefined(yield* reasonOf(thread));

      const first = yield* policy.resolve(input);
      assert.include(first.memory, "- F1: Here");
      yield* addFact(project, "Later");
      assert.deepEqual(yield* policy.resolve(input), first);

      yield* setMode("off");
      const silent = makeThread("policy off");
      assert.deepEqual(
        yield* policy.resolve({ thread: silent, modelSelection: silent.modelSelection }),
        basePolicy,
      );
    }).pipe(
      Effect.provide(
        MemoryRuntimePolicy.layer.pipe(Layer.provide(basePolicyLayer), Layer.provideMerge(layer)),
      ),
    ),
  );

  it.effect("drops the stored block of a deleted thread, at startup and when it happens", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [kept, before, during] = [
        yield* saveThread(makeThread("kept")),
        yield* saveThread(makeThread("deleted before")),
        yield* saveThread(makeThread("deleted during")),
      ];
      for (const thread of [kept, before, during]) yield* forThread(thread);
      const markDeleted = (thread: OrchestrationV2AppThread) =>
        sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${created}
          WHERE thread_id = ${thread.id}`;

      yield* markDeleted(before);
      const deletion = Effect.gen(function* () {
        assert.isUndefined(yield* reasonOf(before));
        assert.isDefined(yield* reasonOf(during));
        yield* markDeleted(during);
        return { type: "thread.deleted" as const };
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
      yield* MemorySnapshots.forgetDeletedThreads(Stream.fromEffect(deletion));
      assert.isUndefined(yield* reasonOf(during));
      assert.strictEqual(yield* reasonOf(kept), "frozen: new-thread");
    }).pipe(Effect.provide(layer)),
  );
});
