import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as MemoryStore from "./MemoryStore.ts";
import * as MemoryTimeline from "./MemoryTimeline.ts";
import { renderWakeBlock } from "./wakeBlock.ts";

type OmittedReason = "disabled" | "linked" | "guest-share" | "existing-thread" | "too-large";

type Snapshot =
  | { readonly status: "frozen"; readonly reason: string; readonly block: string }
  | { readonly status: "omitted"; readonly reason: string; readonly block: null };

type StoredSnapshot = Snapshot & { readonly projectId: string | null };

const omitted = (reason: OmittedReason): Snapshot => ({ status: "omitted", reason, block: null });

/** Reasons a child shares with its parent; `existing-thread` is only about the parent itself. */
const INHERITED_REASONS: ReadonlySet<string> = new Set<OmittedReason>([
  "disabled",
  "linked",
  "guest-share",
]);

type SnapshotThread = Pick<
  OrchestrationV2AppThread,
  "id" | "projectId" | "lineage" | "linkOrigin" | "delegatedFrom" | "historyOrigin"
>;

export class MemorySnapshots extends Context.Service<
  MemorySnapshots,
  {
    /**
     * The memory block this thread keeps for life, decided on its first turn. Providers put it in
     * the system text, so a block that changed between turns would reload the provider session and
     * lose its prompt cache. Never fails: without memory the turn still starts.
     */
    readonly forThread: (thread: SnapshotThread) => Effect.Effect<string | undefined>;
    /**
     * The block a new thread in this project would get now. Stores nothing. Null stands for a
     * project with no facts of its own.
     */
    readonly preview: (
      projectId: ProjectId | null,
    ) => Effect.Effect<
      string | undefined,
      MemoryStore.MemoryStoreError | MemoryStore.MemoryUnavailableError
    >;
    /** Whether a guest can read this thread, or a thread it reports back to. */
    readonly sharedWithGuest: (
      threadId: ThreadId,
    ) => Effect.Effect<boolean, MemoryStore.MemoryStoreError>;
  }
>()("t3/memory/MemorySnapshots") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* MemoryStore.MemoryStore;
  const timeline = yield* MemoryTimeline.MemoryTimeline;
  const projects = yield* ProjectStore.ProjectStoreV2;

  const failed = (operation: string) => (cause: unknown) =>
    new MemoryStore.MemoryStoreError({ operation, cause });

  const readSnapshot = Effect.fnUntraced(function* (threadId: ThreadId) {
    const [row] = yield* sql<StoredSnapshot>`
      SELECT s.status, s.reason, s.block, p.project_id AS "projectId"
      FROM memory_snapshot AS s
      LEFT JOIN memory_project AS p ON p.project_no = s.project_no
      WHERE s.thread_id = ${threadId}
    `;
    return row;
  });

  const timelineFor = Effect.fnUntraced(function* (projectId: ProjectId | null) {
    const shown = yield* store.timelineProjects();
    if (!shown.some((project) => project.projectId === projectId) || projectId === null) {
      return { leafCount: 0, nodes: [], otherProjects: [] };
    }
    const titles = new Map(shown.map((project) => [project.projectId, project.title]));
    titles.delete(projectId);
    const latest = yield* timeline.latestLeaves([...titles.keys()]);
    return {
      ...(yield* timeline.nearby(projectId)),
      otherProjects: latest.map((leaf) => ({
        projectNo: leaf.projectNo,
        name: titles.get(leaf.projectId) ?? "",
        latest: leaf,
      })),
    };
  });

  const preview: MemorySnapshots["Service"]["preview"] = Effect.fn("MemorySnapshots.preview")(
    function* (projectId) {
      const project =
        projectId === null
          ? Option.none()
          : yield* projects
              .get(projectId, { includeDeleted: true })
              .pipe(Effect.mapError(failed("preview")));
      return renderWakeBlock({
        projectName: Option.match(project, { onNone: () => "", onSome: ({ title }) => title }),
        globalFacts: yield* store.activeFacts(null),
        projectFacts: projectId === null ? [] : yield* store.activeFacts(projectId),
        ...(yield* timelineFor(projectId)),
      });
    },
  );

  const sharedWithGuest: MemorySnapshots["Service"]["sharedWithGuest"] = Effect.fn(
    "MemorySnapshots.sharedWithGuest",
  )(function* (threadId) {
    const now = DateTime.formatIso(yield* DateTime.now);
    // Climbs only from children shown inside their parent: a fork is a thread of its own.
    const rows = yield* sql`
      WITH RECURSIVE reader(thread_id) AS (
        SELECT ${threadId}
        UNION
        SELECT json_extract(child.payload_json, '$.lineage.parentThreadId')
        FROM reader
        JOIN orchestration_v2_projection_threads AS child ON child.thread_id = reader.thread_id
        WHERE json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
          OR json_extract(child.payload_json, '$.lineage.sideChat') = 1
      )
      SELECT 1 FROM reader
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = reader.thread_id
      WHERE json_extract(thread.payload_json, '$.guestShare.expiresAt') > ${now}
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(failed("sharedWithGuest")));
    return rows.length > 0;
  });

  const decide = Effect.fnUntraced(function* (thread: SnapshotThread) {
    if ((yield* store.mode(thread.projectId)) === "off") return omitted("disabled");
    // MCP-launched threads store `delegatedFrom: null` at runtime.
    if (thread.linkOrigin != null || thread.delegatedFrom != null) return omitted("linked");
    if (yield* sharedWithGuest(thread.id)) return omitted("guest-share");

    const { parentThreadId, relationshipToParent, sideChat } = thread.lineage;
    const parent = parentThreadId === null ? undefined : yield* readSnapshot(parentThreadId);
    if (relationshipToParent === "fork" || sideChat === true) {
      return parent ?? omitted("existing-thread");
    }
    if (
      parent !== undefined &&
      parent.projectId === thread.projectId &&
      (parent.status === "frozen" || INHERITED_REASONS.has(parent.reason))
    ) {
      return parent;
    }

    const turns = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_provider_turns WHERE thread_id = ${thread.id} LIMIT 1
    `;
    if (thread.historyOrigin !== undefined || turns.length > 0) return omitted("existing-thread");

    const block = yield* preview(thread.projectId);
    return block === undefined
      ? omitted("too-large")
      : ({ status: "frozen", reason: "new-thread", block } satisfies Snapshot);
  });

  const freeze = Effect.fnUntraced(function* (thread: SnapshotThread, snapshot: Snapshot) {
    const now = DateTime.formatIso(yield* DateTime.now);
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO memory_project (project_id) VALUES (${thread.projectId})
          ON CONFLICT DO NOTHING
        `;
        yield* sql`
          INSERT INTO memory_snapshot (thread_id, status, reason, project_no, block, created_at)
          SELECT ${thread.id}, ${snapshot.status}, ${snapshot.reason}, project_no,
            ${snapshot.block}, ${now}
          FROM memory_project WHERE project_id = ${thread.projectId}
          ON CONFLICT (thread_id) DO NOTHING
        `;
        // Read back what won, so two callers at once always agree.
        return yield* readSnapshot(thread.id);
      }),
    );
  });

  const forThread: MemorySnapshots["Service"]["forThread"] = Effect.fn("MemorySnapshots.forThread")(
    function* (thread) {
      if (!store.available) return undefined;
      const snapshot =
        (yield* readSnapshot(thread.id)) ?? (yield* freeze(thread, yield* decide(thread)));
      return snapshot?.block ?? undefined;
    },
    // The cause may quote memory text, so only its kind is logged.
    Effect.catch((error) =>
      Effect.logWarning("Could not read this thread's memory; the turn starts without it.").pipe(
        Effect.annotateLogs({ error: error._tag }),
        Effect.as(undefined),
      ),
    ),
  );

  return MemorySnapshots.of({ forThread, preview, sharedWithGuest });
});

export const layer = Layer.effect(MemorySnapshots, make);

/**
 * Deletes the stored blocks and timeline entries of deleted threads: those deleted before this
 * start, then each one `events` reports.
 */
export const forgetDeletedThreads = Effect.fn("MemorySnapshots.forgetDeletedThreads")(function* <E>(
  events: Stream.Stream<Pick<OrchestrationV2DomainEvent, "type">, E>,
) {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* MemoryStore.MemoryStore;
  const timeline = yield* MemoryTimeline.MemoryTimeline;
  if (!store.available) return;
  const sweep = sql`
    DELETE FROM memory_snapshot WHERE NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_threads AS thread
      WHERE thread.thread_id = memory_snapshot.thread_id AND thread.deleted_at IS NULL
    )
  `.pipe(
    Effect.andThen(timeline.forgetDeletedThreads()),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not delete the memory of deleted threads.", cause),
    ),
  );
  yield* sweep;
  yield* Stream.runForEach(events, (event) =>
    event.type === "thread.deleted" ? sweep : Effect.void,
  );
});
