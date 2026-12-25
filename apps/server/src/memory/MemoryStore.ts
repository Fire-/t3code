import { type AgentMemoryMode } from "@t3tools/contracts/settings";
import {
  MEMORY_FACT_MAX_BYTES,
  type MemoryFact,
  type MemoryFactRef,
  MemoryFactStatus,
} from "@t3tools/contracts/memory";
import { type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { byteLength, singleLine } from "@t3tools/shared/memoryText";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { runMemoryMigrations } from "./MemoryMigrations.ts";
import { clipBytes, looksSecret } from "./memoryText.ts";
import { withoutFacts } from "./wakeBlock.ts";

const REASON_MAX_BYTES = 200;
const SEARCH_LIMIT = 20;
/** The search index holds trigrams, so it cannot match a shorter word. */
const INDEXED_WORD_LENGTH = 3;

// Fact text and ids stay out of every message and attribute here: errors reach logs and traces.

export class MemoryStoreError extends Schema.TaggedError<MemoryStoreError>()("MemoryStoreError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Memory operation '${this.operation}' failed.`;
  }
}

/** Memory's own migrations failed at startup; the rest of the server runs without it. */
export class MemoryUnavailableError extends Schema.TaggedError<MemoryUnavailableError>()(
  "MemoryUnavailableError",
  {},
) {
  override get message(): string {
    return "Memory is unavailable: its database tables could not be set up when the server started.";
  }
}

export class MemoryFactNotFoundError extends Schema.TaggedError<MemoryFactNotFoundError>()(
  "MemoryFactNotFoundError",
  {},
) {
  override get message(): string {
    return "No fact has that id in this project or in global memory.";
  }
}

export class MemoryFactSizeError extends Schema.TaggedError<MemoryFactSizeError>()(
  "MemoryFactSizeError",
  { bytes: Schema.Int },
) {
  override get message(): string {
    return this.bytes === 0
      ? "The fact is empty."
      : `A fact holds at most ${MEMORY_FACT_MAX_BYTES} bytes; this one is ${this.bytes}. Shorten it.`;
  }
}

export class MemoryFactSecretError extends Schema.TaggedError<MemoryFactSecretError>()(
  "MemoryFactSecretError",
  {},
) {
  override get message(): string {
    return "This looks like it contains a password, token or key. Memory is sent to every provider you use, so it was not saved.";
  }
}

export class MemoryFactInactiveError extends Schema.TaggedError<MemoryFactInactiveError>()(
  "MemoryFactInactiveError",
  {
    status: MemoryFactStatus,
    /** The active fact that took over, when one did. */
    replacement: Schema.NullOr(Schema.String),
  },
) {
  override get message(): string {
    return this.status === "superseded"
      ? "That fact was already replaced by a newer one."
      : "That fact is archived.";
  }
}

export class MemoryFactDuplicateError extends Schema.TaggedError<MemoryFactDuplicateError>()(
  "MemoryFactDuplicateError",
  {},
) {
  override get message(): string {
    return "Another active fact already says exactly this.";
  }
}

type ReadError = MemoryStoreError | MemoryUnavailableError;
type FactTextError = MemoryFactSizeError | MemoryFactSecretError;

/** Null is global memory. */
type FactHome = ProjectId | null;

export interface FoundLeaf {
  readonly projectId: ProjectId;
  readonly projectNo: number;
  readonly start: number;
  readonly span: number;
  readonly text: string;
  readonly firstDate: string;
  readonly lastDate: string;
  readonly threadId: ThreadId;
}

export class MemoryStore extends Context.Service<
  MemoryStore,
  {
    /** False when memory's migration failed at startup. */
    readonly available: boolean;
    /** The project's memory setting, with its override applied. */
    readonly mode: (projectId: ProjectId) => Effect.Effect<AgentMemoryMode, MemoryStoreError>;
    /** Projects that keep a timeline: not deleted, and with memory set to `full`. */
    readonly timelineProjects: () => Effect.Effect<
      ReadonlyArray<{ readonly projectId: ProjectId; readonly title: string }>,
      MemoryStoreError
    >;
    /** Every fact in every status, newest first. */
    readonly listFacts: () => Effect.Effect<ReadonlyArray<MemoryFact>, ReadError>;
    readonly subscribeFacts: () => Stream.Stream<ReadonlyArray<MemoryFact>, ReadError>;
    /** Active facts in the order they win space: pinned, newest, highest id. */
    readonly activeFacts: (home: FactHome) => Effect.Effect<ReadonlyArray<MemoryFact>, ReadError>;
    /**
     * `project` covers one project and global facts; `all` adds projects whose memory is on.
     * Leaves are timeline entries of single threads, from projects that keep a timeline.
     */
    readonly search: (input: {
      readonly query: string;
      readonly scope: "project" | "global" | "all";
      readonly projectId: ProjectId;
    }) => Effect.Effect<
      { readonly facts: ReadonlyArray<MemoryFact>; readonly leaves: ReadonlyArray<FoundLeaf> },
      ReadError
    >;
    /** Returns the existing fact when the same text is already active there. */
    readonly addFact: (input: {
      readonly home: FactHome;
      readonly text: string;
      readonly pinned?: boolean;
      readonly createdBy: MemoryFact["createdBy"];
      readonly sourceThreadId?: ThreadId;
      readonly allowSecret?: boolean;
    }) => Effect.Effect<MemoryFact, ReadError | FactTextError>;
    /** The new fact keeps the old one's scope, project and pin. */
    readonly replaceFact: (input: {
      readonly id: MemoryFactRef;
      readonly text: string;
      /** The caller sees only this project's facts and global ones. */
      readonly projectId: ProjectId;
      readonly createdBy: MemoryFact["createdBy"];
      readonly sourceThreadId?: ThreadId;
    }) => Effect.Effect<
      MemoryFact,
      ReadError | FactTextError | MemoryFactNotFoundError | MemoryFactInactiveError
    >;
    /** Changes a fact in place and keeps its id. */
    readonly editFact: (input: {
      readonly id: MemoryFactRef;
      readonly home: FactHome;
      readonly text: string;
      readonly pinned: boolean;
      readonly allowSecret?: boolean;
    }) => Effect.Effect<
      MemoryFact,
      ReadError | FactTextError | MemoryFactNotFoundError | MemoryFactDuplicateError
    >;
    readonly archiveFact: (input: {
      readonly id: MemoryFactRef;
      readonly reason?: string;
      /** Limits the caller to this project's facts and global ones. */
      readonly projectId?: ProjectId;
    }) => Effect.Effect<
      MemoryFact,
      ReadError | MemoryFactSecretError | MemoryFactNotFoundError | MemoryFactInactiveError
    >;
    readonly restoreFact: (
      id: MemoryFactRef,
    ) => Effect.Effect<
      MemoryFact,
      ReadError | MemoryFactNotFoundError | MemoryFactInactiveError | MemoryFactDuplicateError
    >;
    /** Deletes the fact and every older version it replaced. Returns the deleted ids. */
    readonly deleteFact: (input: {
      readonly id: MemoryFactRef;
      /** Also blanks it in blocks threads already hold. Those threads reload once. */
      readonly removeFromOpenThreads: boolean;
    }) => Effect.Effect<ReadonlyArray<MemoryFactRef>, ReadError | MemoryFactNotFoundError>;
  }
>()("t3/memory/MemoryStore") {}

interface FactRow {
  readonly no: number;
  readonly scope: MemoryFact["scope"];
  readonly projectId: string | null;
  readonly text: string;
  readonly pinned: number;
  readonly status: MemoryFact["status"];
  readonly supersededBy: number | null;
  readonly archiveReason: string | null;
  readonly createdBy: MemoryFact["createdBy"];
  readonly sourceThreadId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const factRef = (no: number) => `F${no}` as MemoryFactRef;
const factNo = (ref: MemoryFactRef) => Number(ref.slice(1));

// The table's own CHECK constraints guarantee these values.
const toFact = (row: FactRow): MemoryFact => ({
  id: factRef(row.no),
  scope: row.scope,
  projectId: row.projectId as ProjectId | null,
  text: row.text,
  pinned: row.pinned === 1,
  status: row.status,
  supersededBy: row.supersededBy === null ? null : factRef(row.supersededBy),
  archiveReason: row.archiveReason,
  createdBy: row.createdBy,
  sourceThreadId: row.sourceThreadId as ThreadId | null,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const checkedText = Effect.fnUntraced(function* (raw: string, allowSecret: boolean) {
  const text = singleLine(raw);
  const bytes = byteLength(text);
  if (bytes === 0 || bytes > MEMORY_FACT_MAX_BYTES)
    return yield* new MemoryFactSizeError({ bytes });
  if (!allowSecret && looksSecret(text)) return yield* new MemoryFactSecretError();
  return text;
});

/** SQLite uses up a number for each insert it skips on conflict, so this looks first. */
export const numberProject = (sql: SqlClient.SqlClient, projectId: ProjectId) => sql`
  INSERT INTO memory_project (project_id)
  SELECT ${projectId} WHERE NOT EXISTS (
    SELECT 1 FROM memory_project WHERE project_id = ${projectId}
  )
`;

const make = Effect.fn("MemoryStore.make")(function* (available: boolean) {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  // Every change re-emits the whole list, so slow subscribers need only the newest signal.
  const changes = yield* PubSub.sliding<void>(1);

  const ready = available ? Effect.void : Effect.fail(new MemoryUnavailableError());
  const failed = (operation: string) => ({
    SqlError: (cause: SqlError.SqlError) => Effect.fail(new MemoryStoreError({ operation, cause })),
  });
  // Uninterruptible so a cancelled request cannot commit without telling subscribers.
  const commit = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    ready.pipe(
      Effect.andThen(sql.withTransaction(effect)),
      Effect.tap(() => PubSub.publish(changes, undefined)),
      Effect.uninterruptible,
    );
  const select = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    ready.pipe(Effect.andThen(effect.pipe(NodeSqliteClient.readOnly)));

  const indexed =
    available &&
    (yield* sql`SELECT 1 FROM sqlite_master WHERE name = 'memory_search_index'`.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orElseSucceed(() => false),
    ));

  const columns = sql`f.fact_no AS "no", f.scope, p.project_id AS "projectId", f.text, f.pinned,
    f.status, f.superseded_by AS "supersededBy", f.archive_reason AS "archiveReason",
    f.created_by AS "createdBy", f.source_thread_id AS "sourceThreadId",
    f.created_at AS "createdAt", f.updated_at AS "updatedAt"`;
  const facts = sql`memory_fact AS f LEFT JOIN memory_project AS p ON p.project_no = f.project_no`;

  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const findFact = Effect.fnUntraced(function* (no: number, visibleTo?: ProjectId) {
    const [row] = yield* sql<FactRow>`SELECT ${columns} FROM ${facts} WHERE f.fact_no = ${no}`;
    if (
      row === undefined ||
      (visibleTo !== undefined && row.projectId !== null && row.projectId !== visibleTo)
    ) {
      return yield* new MemoryFactNotFoundError();
    }
    return row;
  });

  const findActive = Effect.fnUntraced(function* (projectNo: number | null, text: string) {
    const [row] = yield* sql<{ readonly no: number }>`
      SELECT fact_no AS "no" FROM memory_fact
      WHERE status = 'active' AND COALESCE(project_no, 0) = ${projectNo ?? 0} AND text = ${text}
    `;
    return row?.no;
  });

  const projectNumber = Effect.fnUntraced(function* (home: FactHome) {
    if (home === null) return null;
    yield* numberProject(sql, home);
    const [row] = yield* sql<{ readonly no: number }>`
      SELECT project_no AS "no" FROM memory_project WHERE project_id = ${home}
    `;
    return row!.no;
  });

  const insertFact = Effect.fnUntraced(function* (input: {
    readonly projectNo: number | null;
    readonly text: string;
    readonly pinned: boolean;
    readonly createdBy: MemoryFact["createdBy"];
    readonly sourceThreadId: ThreadId | undefined;
  }) {
    const at = yield* now;
    const [row] = yield* sql<{ readonly no: number }>`
      INSERT INTO memory_fact
        (scope, project_no, text, pinned, created_by, source_thread_id, created_at, updated_at)
      VALUES (${input.projectNo === null ? "global" : "project"}, ${input.projectNo}, ${input.text},
        ${input.pinned ? 1 : 0}, ${input.createdBy}, ${input.sourceThreadId ?? null}, ${at}, ${at})
      RETURNING fact_no AS "no"
    `;
    return row!.no;
  });

  const readMode = Effect.fn("MemoryStore.mode")(function* (projectId: ProjectId) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError((cause) => new MemoryStoreError({ operation: "mode", cause })),
    );
    return resolveProjectSettings(settings, projectId).settings.agentMemory;
  });

  const listFacts = Effect.fn("MemoryStore.listFacts")(function* () {
    const rows = yield* select(sql<FactRow>`
        SELECT ${columns} FROM ${facts}
        ORDER BY f.pinned DESC, f.updated_at DESC, f.fact_no DESC
      `).pipe(Effect.catchTags(failed("listFacts")));
    return rows.map(toFact);
  });

  const activeFacts: MemoryStore["Service"]["activeFacts"] = Effect.fn("MemoryStore.activeFacts")(
    function* (home) {
      const rows = yield* select(sql<FactRow>`
          SELECT ${columns} FROM ${facts}
          WHERE f.status = 'active'
            AND ${home === null ? sql`f.scope = 'global'` : sql`p.project_id = ${home}`}
          ORDER BY f.pinned DESC, f.updated_at DESC, f.fact_no DESC
        `).pipe(Effect.catchTags(failed("activeFacts")));
      return rows.map(toFact);
    },
  );

  const projectsIn = Effect.fnUntraced(function* (modes: ReadonlyArray<AgentMemoryMode>) {
    const settings = yield* serverSettings.getSettings;
    return (yield* projects.list()).filter(({ projectId }) =>
      modes.includes(resolveProjectSettings(settings, projectId).settings.agentMemory),
    );
  });

  const timelineProjects = Effect.fn("MemoryStore.timelineProjects")(function* () {
    return yield* projectsIn(["full"]).pipe(
      Effect.mapError((cause) => new MemoryStoreError({ operation: "timelineProjects", cause })),
    );
  });

  const search: MemoryStore["Service"]["search"] = Effect.fn("MemoryStore.search")(function* ({
    query,
    scope,
    projectId,
  }) {
    const words = singleLine(query)
      .split(" ")
      .filter((word) => word !== "");
    if (words.length === 0) return { facts: [], leaves: [] };
    const reachable = Effect.fnUntraced(
      function* (modes: ReadonlyArray<AgentMemoryMode>) {
        if (scope === "global") return [];
        const ids = (yield* projectsIn(modes)).map((project) => project.projectId);
        return scope === "project" ? ids.filter((id) => id === projectId) : ids;
      },
      Effect.mapError((cause) => new MemoryStoreError({ operation: "search", cause })),
    );
    const withFacts = yield* reachable(["facts", "full"]);
    const withTimeline = yield* reachable(["full"]);
    const indexedWords = words.filter((word) => [...word].length >= INDEXED_WORD_LENGTH);
    // Index rows are facts at even numbers and timeline nodes at odd ones; the scan copies that.
    const hits = (every: boolean) => {
      if (indexed && indexedWords.length > 0) {
        return sql`(
          SELECT rowid AS hit, bm25(memory_search_index) AS score
          FROM memory_search_index
          WHERE memory_search_index MATCH ${indexedWords
            .map((word) => `"${word.replaceAll('"', '""')}"`)
            .join(every ? " AND " : " OR ")}
        )`;
      }
      const matches = (every ? sql.and : sql.or)(
        words.map(
          (word) => sql`text LIKE ${`%${word.replaceAll(/[\\%_]/g, "\\$&")}%`} ESCAPE '\\'`,
        ),
      );
      return sql`(
        SELECT fact_no * 2 AS hit, 0 AS score FROM memory_fact WHERE ${matches}
        UNION ALL
        SELECT node_id * 2 + 1, 0 FROM memory_node WHERE ${matches}
      )`;
    };
    const run = (every: boolean) =>
      Effect.all({
        facts: sql<FactRow>`
          SELECT ${columns}
          FROM ${hits(every)} AS hits
          JOIN memory_fact AS f ON hits.hit % 2 = 0 AND f.fact_no = hits.hit / 2
          LEFT JOIN memory_project AS p ON p.project_no = f.project_no
          WHERE f.scope = 'global' OR ${sql.in("p.project_id", withFacts)}
          ORDER BY f.status <> 'active', hits.score, f.updated_at DESC, f.fact_no DESC
          LIMIT ${SEARCH_LIMIT}
        `,
        leaves: sql<FoundLeaf>`
          SELECT p.project_id AS "projectId", p.project_no AS "projectNo", n.start_leaf AS "start",
            n.span, n.text, n.first_date AS "firstDate", n.last_date AS "lastDate",
            n.thread_id AS "threadId"
          FROM ${hits(every)} AS hits
          JOIN memory_node AS n ON hits.hit % 2 = 1 AND n.node_id = hits.hit / 2
          JOIN memory_project AS p ON p.project_no = n.project_no
          WHERE n.span = 1 AND n.state = 'ready' AND ${sql.in("p.project_id", withTimeline)}
          ORDER BY hits.score, n.ended_at DESC, n.node_id DESC
          LIMIT ${SEARCH_LIMIT}
        `,
      });
    const found = yield* select(
      run(true).pipe(
        Effect.filterOrElse(
          ({ facts, leaves }) => facts.length + leaves.length > 0,
          () => run(false),
        ),
      ),
    ).pipe(Effect.catchTags(failed("search")));
    return { ...found, facts: found.facts.map(toFact) };
  });

  const addFact: MemoryStore["Service"]["addFact"] = Effect.fn("MemoryStore.addFact")(
    function* (input) {
      const text = yield* checkedText(input.text, input.allowSecret === true);
      return yield* commit(
        Effect.gen(function* () {
          const projectNo = yield* projectNumber(input.home);
          const no =
            (yield* findActive(projectNo, text)) ??
            (yield* insertFact({
              projectNo,
              text,
              pinned: input.pinned === true,
              createdBy: input.createdBy,
              sourceThreadId: input.sourceThreadId,
            }));
          return toFact(yield* findFact(no).pipe(Effect.orDie));
        }),
      ).pipe(Effect.catchTags(failed("addFact")));
    },
  );

  const requireActive = Effect.fnUntraced(function* (row: FactRow) {
    if (row.status === "active") return;
    // A replacement may itself have been replaced, so name the end of the chain.
    const [last] =
      row.supersededBy === null
        ? []
        : yield* sql<{ readonly no: number }>`
            WITH RECURSIVE chain(no) AS (
              SELECT ${row.supersededBy}
              UNION
              SELECT f.superseded_by FROM memory_fact AS f JOIN chain ON f.fact_no = chain.no
              WHERE f.superseded_by IS NOT NULL
            )
            SELECT f.fact_no AS "no" FROM chain JOIN memory_fact AS f ON f.fact_no = chain.no
            WHERE f.superseded_by IS NULL
          `;
    return yield* new MemoryFactInactiveError({
      status: row.status,
      replacement: last === undefined ? null : factRef(last.no),
    });
  });

  const replaceFact: MemoryStore["Service"]["replaceFact"] = Effect.fn("MemoryStore.replaceFact")(
    function* (input) {
      const text = yield* checkedText(input.text, false);
      return yield* commit(
        Effect.gen(function* () {
          const old = yield* findFact(factNo(input.id), input.projectId);
          yield* requireActive(old);
          if (old.text === text) return toFact(old);
          const projectNo = yield* projectNumber(old.projectId as FactHome);
          const existing = yield* findActive(projectNo, text);
          const no =
            existing ??
            (yield* insertFact({
              projectNo,
              text,
              pinned: old.pinned === 1,
              createdBy: input.createdBy,
              sourceThreadId: input.sourceThreadId,
            }));
          if (existing !== undefined && old.pinned === 1) {
            yield* sql`UPDATE memory_fact SET pinned = 1 WHERE fact_no = ${existing}`;
          }
          yield* sql`
            UPDATE memory_fact
            SET status = 'superseded', superseded_by = ${no}, updated_at = ${yield* now}
            WHERE fact_no = ${old.no}
          `;
          return toFact(yield* findFact(no));
        }),
      ).pipe(Effect.catchTags(failed("replaceFact")));
    },
  );

  const editFact: MemoryStore["Service"]["editFact"] = Effect.fn("MemoryStore.editFact")(
    function* (input) {
      const text = yield* checkedText(input.text, input.allowSecret === true);
      return yield* commit(
        Effect.gen(function* () {
          const old = yield* findFact(factNo(input.id));
          const projectNo = yield* projectNumber(input.home);
          const same = yield* findActive(projectNo, text);
          if (old.status === "active" && same !== undefined && same !== old.no) {
            return yield* new MemoryFactDuplicateError();
          }
          // Pinning alone keeps the date, so a pinned fact does not also jump the order.
          const changed = old.text !== text || old.projectId !== input.home;
          yield* sql`
            UPDATE memory_fact
            SET text = ${text}, scope = ${projectNo === null ? "global" : "project"},
              project_no = ${projectNo}, pinned = ${input.pinned ? 1 : 0},
              updated_at = ${changed ? yield* now : old.updatedAt}
            WHERE fact_no = ${old.no}
          `;
          return toFact(yield* findFact(old.no));
        }),
      ).pipe(Effect.catchTags(failed("editFact")));
    },
  );

  const archiveFact: MemoryStore["Service"]["archiveFact"] = Effect.fn("MemoryStore.archiveFact")(
    function* (input) {
      const whole = singleLine(input.reason ?? "");
      if (looksSecret(whole)) return yield* new MemoryFactSecretError();
      const reason = clipBytes(whole, REASON_MAX_BYTES);
      return yield* commit(
        Effect.gen(function* () {
          const old = yield* findFact(factNo(input.id), input.projectId);
          if (old.status === "archived") return toFact(old);
          yield* requireActive(old);
          yield* sql`
            UPDATE memory_fact
            SET status = 'archived', archive_reason = ${reason === "" ? null : reason},
              updated_at = ${yield* now}
            WHERE fact_no = ${old.no}
          `;
          return toFact(yield* findFact(old.no));
        }),
      ).pipe(Effect.catchTags(failed("archiveFact")));
    },
  );

  const restoreFact: MemoryStore["Service"]["restoreFact"] = Effect.fn("MemoryStore.restoreFact")(
    function* (id) {
      return yield* commit(
        Effect.gen(function* () {
          const old = yield* findFact(factNo(id));
          if (old.status === "active") return toFact(old);
          if (old.status === "superseded") yield* requireActive(old);
          const projectNo = yield* projectNumber(old.projectId as FactHome);
          if ((yield* findActive(projectNo, old.text)) !== undefined) {
            return yield* new MemoryFactDuplicateError();
          }
          yield* sql`
            UPDATE memory_fact
            SET status = 'active', archive_reason = NULL, updated_at = ${yield* now}
            WHERE fact_no = ${old.no}
          `;
          return toFact(yield* findFact(old.no));
        }),
      ).pipe(Effect.catchTags(failed("restoreFact")));
    },
  );

  const deleteFact: MemoryStore["Service"]["deleteFact"] = Effect.fn("MemoryStore.deleteFact")(
    function* ({ id, removeFromOpenThreads }) {
      return yield* commit(
        Effect.gen(function* () {
          const { no } = yield* findFact(factNo(id));
          const deleted = yield* sql<{ readonly no: number }>`
            WITH RECURSIVE older(no) AS (
              SELECT ${no}
              UNION
              SELECT f.fact_no FROM memory_fact AS f JOIN older ON f.superseded_by = older.no
            )
            DELETE FROM memory_fact WHERE fact_no IN (SELECT no FROM older)
            RETURNING fact_no AS "no"
          `;
          const ids = deleted.map((row) => factRef(row.no));
          if (removeFromOpenThreads) {
            const gone = new Set<string>(ids);
            const blocks = yield* sql<{ readonly threadId: string; readonly block: string }>`
              SELECT thread_id AS "threadId", block FROM memory_snapshot WHERE block IS NOT NULL
            `;
            for (const { threadId, block } of blocks) {
              const next = withoutFacts(block, gone);
              if (next === block) continue;
              yield* sql`UPDATE memory_snapshot SET block = ${next} WHERE thread_id = ${threadId}`;
            }
          }
          return ids;
        }),
      ).pipe(Effect.catchTags(failed("deleteFact")));
    },
  );

  const subscribeFacts: MemoryStore["Service"]["subscribeFacts"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading so a change between the two is not lost.
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(listFacts()),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => listFacts())),
        );
      }),
    );

  return MemoryStore.of({
    available,
    mode: readMode,
    timelineProjects,
    listFacts,
    subscribeFacts,
    activeFacts,
    search,
    addFact,
    replaceFact,
    editFact,
    archiveFact,
    restoreFact,
    deleteFact,
  });
});

/** Depends on the migrated T3 database. A failed memory migration disables memory, never the server. */
export const layer = Layer.effect(
  MemoryStore,
  runMemoryMigrations.pipe(
    Effect.as(true),
    Effect.catchCause((cause) =>
      Effect.logError("Memory is off: its database migration failed.", cause).pipe(
        Effect.as(false),
      ),
    ),
    Effect.flatMap(make),
  ),
);
