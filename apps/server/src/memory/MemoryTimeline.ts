import { type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as MemoryStore from "./MemoryStore.ts";
import { completedParents, type NodeRange, topRanges } from "./timelineTree.ts";
import type { WakeNode } from "./wakeBlock.ts";

/** Rows further back than this many nodes of their size are too old to win a line in a block. */
const NEARBY_NODES = 32;
const OTHER_PROJECTS = 3;

// Summaries stay out of every message and attribute here: errors reach logs and traces.

export interface TimelineNode extends WakeNode {
  readonly projectNo: number;
  /** Set on leaves only, with the runs of that thread they cover. */
  readonly threadId: ThreadId | null;
  readonly firstRun: number | null;
  readonly lastRun: number | null;
}

export interface TimelineEntry extends TimelineNode {
  /** The title of a leaf's thread. Null for a parent, and once that thread is deleted. */
  readonly title: string | null;
}

export interface TimelineThread {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  /** Runs up to this ordinal are summarized, or were left out on purpose. */
  readonly coveredThrough: number;
  readonly dueAt: string | null;
  /** Tries at the next leaf that saved nothing. */
  readonly attempts: number;
  readonly hasLeaf: boolean;
}

export interface PendingMerge {
  readonly nodeId: number;
  readonly projectId: ProjectId;
  readonly attempts: number;
  readonly retryAt: string | null;
  /** The two halves, oldest first. Null is a deleted half. */
  readonly halves: readonly [string | null, string | null];
}

type TimelineError = MemoryStore.MemoryStoreError | MemoryStore.MemoryUnavailableError;

export class MemoryTimeline extends Context.Service<
  MemoryTimeline,
  {
    /** Starts following a thread after this run. Does nothing for a thread already followed. */
    readonly follow: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly coveredThrough: number;
    }) => Effect.Effect<void, TimelineError>;
    readonly thread: (
      threadId: ThreadId,
    ) => Effect.Effect<TimelineThread | undefined, TimelineError>;
    readonly followedThreads: () => Effect.Effect<ReadonlyArray<ThreadId>, TimelineError>;
    readonly schedule: (input: {
      readonly threadId: ThreadId;
      readonly dueAt: string | null;
      readonly attempts: number;
    }) => Effect.Effect<void, TimelineError>;
    /** Leaves runs up to this ordinal out of the timeline for good. */
    readonly skipThrough: (
      threadId: ThreadId,
      ordinal: number,
    ) => Effect.Effect<void, TimelineError>;
    /** Leaves out every run a project's followed threads have so far. */
    readonly skipProject: (projectId: ProjectId) => Effect.Effect<void, TimelineError>;
    /** The thread due first, in the future too. */
    readonly nextThread: (
      projectIds: ReadonlyArray<ProjectId>,
    ) => Effect.Effect<TimelineThread | undefined, TimelineError>;
    /**
     * Adds the next leaf and the parents it completes. False when the thread was deleted or its
     * runs were covered meanwhile; nothing is saved then.
     */
    readonly addLeaf: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      /** `coveredThrough` as it was when the summary was started. */
      readonly coveredThrough: number;
      readonly firstRun: number;
      readonly lastRun: number;
      readonly text: string;
      readonly firstDate: string;
      readonly lastDate: string;
      readonly endedAt: string;
      readonly writtenBy: string;
    }) => Effect.Effect<boolean, TimelineError>;
    /** The smallest parent ready to be written, else the one to retry first. */
    readonly nextMerge: (
      projectIds: ReadonlyArray<ProjectId>,
    ) => Effect.Effect<PendingMerge | undefined, TimelineError>;
    /** Null text marks the parent deleted. Saves nothing when a half changed meanwhile. */
    readonly finishMerge: (
      merge: Pick<PendingMerge, "nodeId" | "halves">,
      result: { readonly text: string | null; readonly writtenBy: string },
    ) => Effect.Effect<void, TimelineError>;
    readonly retryMerge: (nodeId: number, retryAt: string) => Effect.Effect<void, TimelineError>;
    /** What a block for this project may show: recent nodes of each size. */
    readonly nearby: (
      projectId: ProjectId,
    ) => Effect.Effect<
      { readonly leafCount: number; readonly nodes: ReadonlyArray<TimelineNode> },
      TimelineError
    >;
    /** The newest leaf of the most recently active of these projects, newest first. */
    readonly latestLeaves: (
      projectIds: ReadonlyArray<ProjectId>,
    ) => Effect.Effect<
      ReadonlyArray<TimelineNode & { readonly projectId: ProjectId }>,
      TimelineError
    >;
    /** The few nodes that cover the whole timeline, oldest first, without deleted ones. */
    readonly top: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<TimelineEntry>, TimelineError>;
    /** A node of one of these projects with its two halves; a leaf has none. */
    readonly expand: (
      input: NodeRange & {
        readonly projectIds: ReadonlyArray<ProjectId>;
        /** Which of them, when there are several. */
        readonly projectNo?: number | undefined;
      },
    ) => Effect.Effect<
      { readonly node: TimelineEntry; readonly children: ReadonlyArray<TimelineEntry> } | undefined,
      TimelineError
    >;
    /** Deletes one leaf's text and has every summary above it written again without it. */
    readonly deleteLeaf: (projectId: ProjectId, leaf: number) => Effect.Effect<void, TimelineError>;
    readonly clear: (projectId: ProjectId) => Effect.Effect<void, TimelineError>;
    /** Deletes the leaves of threads that no longer exist. */
    readonly forgetDeletedThreads: () => Effect.Effect<void, TimelineError>;
    /** Fires after a deletion, which can leave parents to write again. */
    readonly subscribeDeletions: Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>;
  }
>()("t3/memory/MemoryTimeline") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* MemoryStore.MemoryStore;
  const deletions = yield* PubSub.sliding<void>(1);

  const ready = store.available
    ? Effect.void
    : Effect.fail(new MemoryStore.MemoryUnavailableError());
  const failed = (operation: string) => ({
    SqlError: (cause: unknown) =>
      Effect.fail(new MemoryStore.MemoryStoreError({ operation, cause })),
  });
  const commit = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    ready.pipe(Effect.andThen(sql.withTransaction(effect)), Effect.uninterruptible);
  const commitDeletion = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    commit(effect).pipe(
      Effect.tap(() => PubSub.publish(deletions, undefined)),
      Effect.uninterruptible,
    );
  const select = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    ready.pipe(Effect.andThen(effect.pipe(NodeSqliteClient.readOnly)));

  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const nodeColumns = sql`n.project_no AS "projectNo", n.start_leaf AS "start", n.span, n.state,
    n.text, n.first_date AS "firstDate", n.last_date AS "lastDate", n.thread_id AS "threadId",
    n.first_run AS "firstRun", n.last_run AS "lastRun"`;
  const threadColumns = sql`t.thread_id AS "threadId", p.project_id AS "projectId",
    t.covered_through AS "coveredThrough", t.due_at AS "dueAt", t.attempts,
    EXISTS (
      SELECT 1 FROM memory_node AS n
      WHERE n.span = 1 AND n.state = 'ready' AND n.thread_id = t.thread_id
    ) AS "hasLeaf"`;
  const threads = sql`memory_thread AS t JOIN memory_project AS p ON p.project_no = t.project_no`;

  type ThreadRow = Omit<TimelineThread, "hasLeaf"> & { readonly hasLeaf: number };
  const toThread = (row: ThreadRow | undefined): TimelineThread | undefined =>
    row === undefined ? undefined : { ...row, hasLeaf: row.hasLeaf === 1 };

  const projectNumber = Effect.fnUntraced(function* (projectId: ProjectId) {
    yield* MemoryStore.numberProject(sql, projectId);
    const [row] = yield* sql<{ readonly no: number; readonly leafCount: number }>`
      SELECT project_no AS "no", leaf_count AS "leafCount"
      FROM memory_project WHERE project_id = ${projectId}
    `;
    return row!;
  });

  const follow: MemoryTimeline["Service"]["follow"] = Effect.fn("MemoryTimeline.follow")(
    function* ({ threadId, projectId, coveredThrough }) {
      yield* commit(
        Effect.gen(function* () {
          const { no } = yield* projectNumber(projectId);
          // A thread can move to another project; its next leaf belongs there.
          yield* sql`
            INSERT INTO memory_thread (thread_id, project_no, covered_through)
            VALUES (${threadId}, ${no}, ${coveredThrough})
            ON CONFLICT (thread_id) DO UPDATE SET project_no = excluded.project_no
          `;
        }),
      ).pipe(Effect.catchTags(failed("follow")));
    },
  );

  const thread: MemoryTimeline["Service"]["thread"] = Effect.fn("MemoryTimeline.thread")(
    function* (threadId) {
      const [row] = yield* select(
        sql<ThreadRow>`SELECT ${threadColumns} FROM ${threads} WHERE t.thread_id = ${threadId}`,
      ).pipe(Effect.catchTags(failed("thread")));
      return toThread(row);
    },
  );

  const followedThreads: MemoryTimeline["Service"]["followedThreads"] = Effect.fn(
    "MemoryTimeline.followedThreads",
  )(function* () {
    const rows = yield* select(
      sql<{ readonly threadId: ThreadId }>`SELECT thread_id AS "threadId" FROM memory_thread`,
    ).pipe(Effect.catchTags(failed("followedThreads")));
    return rows.map(({ threadId }) => threadId);
  });

  const schedule: MemoryTimeline["Service"]["schedule"] = Effect.fn("MemoryTimeline.schedule")(
    function* ({ threadId, dueAt, attempts }) {
      yield* commit(sql`
        UPDATE memory_thread SET due_at = ${dueAt}, attempts = ${attempts}
        WHERE thread_id = ${threadId}
      `).pipe(Effect.catchTags(failed("schedule")));
    },
  );

  const skipThrough: MemoryTimeline["Service"]["skipThrough"] = Effect.fn(
    "MemoryTimeline.skipThrough",
  )(function* (threadId, ordinal) {
    yield* commit(sql`
      UPDATE memory_thread
      SET covered_through = MAX(covered_through, ${ordinal}), due_at = NULL, attempts = 0
      WHERE thread_id = ${threadId}
    `).pipe(Effect.catchTags(failed("skipThrough")));
  });

  const skipProject: MemoryTimeline["Service"]["skipProject"] = Effect.fn(
    "MemoryTimeline.skipProject",
  )(function* (projectId) {
    yield* commit(sql`
      UPDATE memory_thread
      SET due_at = NULL, attempts = 0, covered_through = MAX(covered_through, COALESCE((
        SELECT MAX(run.ordinal) FROM orchestration_v2_projection_runs AS run
        WHERE run.thread_id = memory_thread.thread_id
      ), 0))
      WHERE project_no = (SELECT project_no FROM memory_project WHERE project_id = ${projectId})
    `).pipe(Effect.catchTags(failed("skipProject")));
  });

  const nextThread: MemoryTimeline["Service"]["nextThread"] = Effect.fn(
    "MemoryTimeline.nextThread",
  )(function* (projectIds) {
    const [row] = yield* select(sql<ThreadRow>`
      SELECT ${threadColumns} FROM ${threads}
      WHERE t.due_at IS NOT NULL AND ${sql.in("p.project_id", projectIds)}
      ORDER BY t.due_at, t.thread_id LIMIT 1
    `).pipe(Effect.catchTags(failed("nextThread")));
    return toThread(row);
  });

  const addLeaf: MemoryTimeline["Service"]["addLeaf"] = Effect.fn("MemoryTimeline.addLeaf")(
    function* (input) {
      return yield* commit(
        Effect.gen(function* () {
          const claimed = yield* sql`
            UPDATE memory_thread
            SET covered_through = ${input.lastRun}, due_at = NULL, attempts = 0
            WHERE thread_id = ${input.threadId} AND covered_through = ${input.coveredThrough}
              AND EXISTS (
                SELECT 1 FROM orchestration_v2_projection_threads AS thread
                WHERE thread.thread_id = memory_thread.thread_id AND thread.deleted_at IS NULL
              )
            RETURNING 1
          `;
          if (claimed.length === 0) return false;
          const { no, leafCount: leaf } = yield* projectNumber(input.projectId);
          const at = yield* now;
          yield* sql`UPDATE memory_project SET leaf_count = ${leaf + 1} WHERE project_no = ${no}`;
          yield* sql`
            INSERT INTO memory_node (project_no, start_leaf, span, state, text, first_date,
              last_date, ended_at, thread_id, first_run, last_run, written_by, created_at)
            VALUES (${no}, ${leaf}, 1, 'ready', ${input.text}, ${input.firstDate},
              ${input.lastDate}, ${input.endedAt}, ${input.threadId}, ${input.firstRun},
              ${input.lastRun}, ${input.writtenBy}, ${at})
          `;
          for (const { start, span } of completedParents(leaf)) {
            // Threads overlap, so the newest leaf need not hold the first or last date.
            yield* sql`
              INSERT INTO memory_node
                (project_no, start_leaf, span, state, first_date, last_date, ended_at, created_at)
              SELECT ${no}, ${start}, ${span}, 'pending', MIN(first_date), MAX(last_date),
                MAX(ended_at), ${at}
              FROM memory_node
              WHERE project_no = ${no} AND span = ${span / 2}
                AND start_leaf IN (${start}, ${start + span / 2})
            `;
          }
          return true;
        }),
      ).pipe(Effect.catchTags(failed("addLeaf")));
    },
  );

  const readHalves = (nodeId: number) => sql<{
    readonly state: TimelineNode["state"];
    readonly text: string | null;
  }>`
    SELECT half.state, half.text
    FROM memory_node AS n
    JOIN memory_node AS half ON half.project_no = n.project_no AND half.span = n.span / 2
      AND half.start_leaf IN (n.start_leaf, n.start_leaf + n.span / 2)
    WHERE n.node_id = ${nodeId} AND n.state = 'pending'
    ORDER BY half.start_leaf
  `;

  const nextMerge: MemoryTimeline["Service"]["nextMerge"] = Effect.fn("MemoryTimeline.nextMerge")(
    function* (projectIds) {
      const at = yield* now;
      return yield* select(
        Effect.gen(function* () {
          const [row] = yield* sql<Omit<PendingMerge, "halves">>`
            SELECT n.node_id AS "nodeId", p.project_id AS "projectId", n.attempts,
              n.retry_at AS "retryAt"
            FROM memory_node AS n JOIN memory_project AS p ON p.project_no = n.project_no
            WHERE n.state = 'pending' AND ${sql.in("p.project_id", projectIds)}
              AND NOT EXISTS (
                SELECT 1 FROM memory_node AS half
                WHERE half.project_no = n.project_no AND half.span = n.span / 2
                  AND half.start_leaf IN (n.start_leaf, n.start_leaf + n.span / 2)
                  AND half.state = 'pending'
              )
            ORDER BY CASE WHEN COALESCE(n.retry_at, '') <= ${at} THEN '' ELSE n.retry_at END,
              n.span, n.node_id
            LIMIT 1
          `;
          if (row === undefined) return undefined;
          const halves = yield* readHalves(row.nodeId);
          return {
            ...row,
            halves: [halves[0]?.text ?? null, halves[1]?.text ?? null],
          } satisfies PendingMerge;
        }),
      ).pipe(Effect.catchTags(failed("nextMerge")));
    },
  );

  const finishMerge: MemoryTimeline["Service"]["finishMerge"] = Effect.fn(
    "MemoryTimeline.finishMerge",
  )(function* ({ nodeId, halves }, { text, writtenBy }) {
    yield* commit(
      Effect.gen(function* () {
        const current = yield* readHalves(nodeId);
        if (
          current.length !== 2 ||
          current.some((half, index) => half.state === "pending" || half.text !== halves[index])
        )
          return;
        yield* sql`
          UPDATE memory_node
          SET state = ${text === null ? "deleted" : "ready"}, text = ${text},
            written_by = ${writtenBy}, attempts = 0, retry_at = NULL
          WHERE node_id = ${nodeId}
        `;
      }),
    ).pipe(Effect.catchTags(failed("finishMerge")));
  });

  const retryMerge: MemoryTimeline["Service"]["retryMerge"] = Effect.fn(
    "MemoryTimeline.retryMerge",
  )(function* (nodeId, retryAt) {
    yield* commit(sql`
      UPDATE memory_node SET attempts = attempts + 1, retry_at = ${retryAt}
      WHERE node_id = ${nodeId} AND state = 'pending'
    `).pipe(Effect.catchTags(failed("retryMerge")));
  });

  const nearby: MemoryTimeline["Service"]["nearby"] = Effect.fn("MemoryTimeline.nearby")(
    function* (projectId) {
      return yield* select(
        Effect.gen(function* () {
          const [project] = yield* sql<{ readonly no: number; readonly leafCount: number }>`
            SELECT project_no AS "no", leaf_count AS "leafCount"
            FROM memory_project WHERE project_id = ${projectId}
          `;
          if (project === undefined || project.leafCount === 0) return { leafCount: 0, nodes: [] };
          const nodes: Array<TimelineNode> = [];
          for (let span = 1; span <= project.leafCount; span *= 2) {
            nodes.push(
              ...(yield* sql<TimelineNode>`
                SELECT ${nodeColumns} FROM memory_node AS n
                WHERE n.project_no = ${project.no} AND n.span = ${span}
                  AND n.start_leaf > ${project.leafCount - NEARBY_NODES * span}
                ORDER BY n.start_leaf
              `),
            );
          }
          return { leafCount: project.leafCount, nodes };
        }),
      ).pipe(Effect.catchTags(failed("nearby")));
    },
  );

  const latestLeaves: MemoryTimeline["Service"]["latestLeaves"] = Effect.fn(
    "MemoryTimeline.latestLeaves",
  )(function* (projectIds) {
    return yield* select(sql<TimelineNode & { readonly projectId: ProjectId }>`
      SELECT ${nodeColumns}, p.project_id AS "projectId"
      FROM memory_project AS p
      JOIN memory_node AS n ON n.node_id = (
        SELECT latest.node_id FROM memory_node AS latest
        WHERE latest.project_no = p.project_no AND latest.span = 1 AND latest.state = 'ready'
        ORDER BY latest.ended_at DESC, latest.start_leaf DESC LIMIT 1
      )
      WHERE ${sql.in("p.project_id", projectIds)}
      ORDER BY n.ended_at DESC, n.project_no LIMIT ${OTHER_PROJECTS}
    `).pipe(Effect.catchTags(failed("latestLeaves")));
  });

  const readNode = Effect.fnUntraced(function* (projectNo: number, { start, span }: NodeRange) {
    const [row] = yield* sql<TimelineEntry>`
      SELECT ${nodeColumns}, thread.title
      FROM memory_node AS n
      LEFT JOIN orchestration_v2_projection_threads AS thread
        ON thread.thread_id = n.thread_id AND thread.deleted_at IS NULL
      WHERE n.project_no = ${projectNo} AND n.span = ${span} AND n.start_leaf = ${start}
    `;
    return row;
  });

  const top: MemoryTimeline["Service"]["top"] = Effect.fn("MemoryTimeline.top")(
    function* (projectId) {
      return yield* select(
        Effect.gen(function* () {
          const [project] = yield* sql<{ readonly no: number; readonly leafCount: number }>`
            SELECT project_no AS "no", leaf_count AS "leafCount"
            FROM memory_project WHERE project_id = ${projectId}
          `;
          if (project === undefined) return [];
          const nodes = yield* Effect.forEach(topRanges(project.leafCount), (range) =>
            readNode(project.no, range),
          );
          return nodes.flatMap((node) =>
            node === undefined || node.state === "deleted" ? [] : [node],
          );
        }),
      ).pipe(Effect.catchTags(failed("top")));
    },
  );

  const expand: MemoryTimeline["Service"]["expand"] = Effect.fn("MemoryTimeline.expand")(
    function* ({ projectIds, projectNo, start, span }) {
      return yield* select(
        Effect.gen(function* () {
          const [project] = yield* sql<{ readonly no: number }>`
            SELECT p.project_no AS "no" FROM memory_project AS p
            WHERE ${sql.in("p.project_id", projectIds)}
              AND ${projectNo === undefined ? sql.literal("TRUE") : sql`p.project_no = ${projectNo}`}
          `;
          if (project === undefined) return undefined;
          const node = yield* readNode(project.no, { start, span });
          if (node === undefined) return undefined;
          const half = span / 2;
          const children =
            span === 1
              ? []
              : yield* Effect.forEach([start, start + half], (from) =>
                  readNode(project.no, { start: from, span: half }),
                );
          return { node, children: children.filter((child) => child !== undefined) };
        }),
      ).pipe(Effect.catchTags(failed("expand")));
    },
  );

  const tombstone = Effect.fnUntraced(function* (projectNo: number, leaf: number) {
    const deleted = yield* sql`
      UPDATE memory_node SET state = 'deleted', text = NULL
      WHERE project_no = ${projectNo} AND span = 1 AND start_leaf = ${leaf} AND state <> 'deleted'
      RETURNING 1
    `;
    if (deleted.length === 0) return;
    yield* sql`
      UPDATE memory_node
      SET state = 'pending', text = NULL, attempts = 0, retry_at = NULL
      WHERE project_no = ${projectNo} AND span > 1
        AND start_leaf <= ${leaf} AND start_leaf + span > ${leaf}
    `;
  });

  const deleteLeaf: MemoryTimeline["Service"]["deleteLeaf"] = Effect.fn(
    "MemoryTimeline.deleteLeaf",
  )(function* (projectId, leaf) {
    yield* commitDeletion(
      projectNumber(projectId).pipe(Effect.flatMap(({ no }) => tombstone(no, leaf))),
    ).pipe(Effect.catchTags(failed("deleteLeaf")));
  });

  // Rows stay as empty markers: notes in open threads name leaves by number, so none is reused.
  const clear: MemoryTimeline["Service"]["clear"] = Effect.fn("MemoryTimeline.clear")(
    function* (projectId) {
      yield* commitDeletion(sql`
        UPDATE memory_node SET state = 'deleted', text = NULL, attempts = 0, retry_at = NULL
        WHERE project_no = (SELECT project_no FROM memory_project WHERE project_id = ${projectId})
      `).pipe(Effect.catchTags(failed("clear")));
    },
  );

  const forgetDeletedThreads: MemoryTimeline["Service"]["forgetDeletedThreads"] = Effect.fn(
    "MemoryTimeline.forgetDeletedThreads",
  )(function* () {
    const alive = (threadId: string) => sql`EXISTS (
      SELECT 1 FROM orchestration_v2_projection_threads AS thread
      WHERE thread.thread_id = ${sql.literal(threadId)} AND thread.deleted_at IS NULL
    )`;
    yield* commitDeletion(
      Effect.gen(function* () {
        yield* sql`DELETE FROM memory_thread WHERE NOT ${alive("memory_thread.thread_id")}`;
        const leaves = yield* sql<{ readonly projectNo: number; readonly start: number }>`
          SELECT n.project_no AS "projectNo", n.start_leaf AS "start" FROM memory_node AS n
          WHERE n.span = 1 AND n.state = 'ready' AND NOT ${alive("n.thread_id")}
        `;
        for (const { projectNo, start } of leaves) yield* tombstone(projectNo, start);
      }),
    ).pipe(Effect.catchTags(failed("forgetDeletedThreads")));
  });

  return MemoryTimeline.of({
    follow,
    thread,
    followedThreads,
    schedule,
    skipThrough,
    skipProject,
    nextThread,
    addLeaf,
    nextMerge,
    finishMerge,
    retryMerge,
    nearby,
    latestLeaves,
    top,
    expand,
    deleteLeaf,
    clear,
    forgetDeletedThreads,
    subscribeDeletions: PubSub.subscribe(deletions),
  });
});

export const layer = Layer.effect(MemoryTimeline, make);
