import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * No foreign keys to T3's own tables, so memory can never block a T3 write. Search rows use even
 * ids for facts and leave odd ones for timeline entries; both come from explicit integer keys,
 * which `VACUUM` cannot renumber.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE memory_project (
      project_no INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL UNIQUE,
      leaf_count INTEGER NOT NULL DEFAULT 0 CHECK (leaf_count >= 0)
    )
  `;
  yield* sql`
    CREATE TABLE memory_fact (
      fact_no INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL CHECK (scope IN ('global', 'project')),
      project_no INTEGER,
      text TEXT NOT NULL CHECK (length(CAST(text AS BLOB)) BETWEEN 1 AND 180),
      pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
      status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'superseded', 'archived')),
      superseded_by INTEGER,
      archive_reason TEXT,
      created_by TEXT NOT NULL CHECK (created_by IN ('agent', 'user')),
      source_thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK ((scope = 'global') = (project_no IS NULL)),
      CHECK ((status = 'superseded') = (superseded_by IS NOT NULL))
    )
  `;
  yield* sql`
    CREATE INDEX memory_fact_wake_idx
    ON memory_fact (scope, project_no, status, pinned DESC, updated_at DESC, fact_no DESC)
  `;
  yield* sql`
    CREATE UNIQUE INDEX memory_fact_active_text_idx
    ON memory_fact (COALESCE(project_no, 0), text)
    WHERE status = 'active'
  `;
  yield* sql`
    CREATE TABLE memory_snapshot (
      thread_id TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN ('frozen', 'omitted')),
      reason TEXT NOT NULL,
      project_no INTEGER,
      block TEXT,
      created_at TEXT NOT NULL,
      CHECK ((status = 'frozen') = (block IS NOT NULL)),
      CHECK (block IS NULL OR length(CAST(block AS BLOB)) <= 3500)
    )
  `;

  // Only SQLITE_ERROR means this SQLite lacks the FTS5 options; search then scans the facts.
  const created = yield* sql`
    CREATE VIRTUAL TABLE memory_search_index USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = 'trigram remove_diacritics 1'
    )
  `.pipe(
    Effect.as(true),
    Effect.catchIf(
      (cause) =>
        Predicate.hasProperty(cause.reason.cause, "errcode") && cause.reason.cause.errcode === 1,
      (cause) =>
        Effect.logWarning("Memory search index unavailable; search will scan facts.", cause).pipe(
          Effect.as(false),
        ),
    ),
  );
  if (!created) return;
  yield* sql`
    CREATE TRIGGER memory_fact_search_insert AFTER INSERT ON memory_fact BEGIN
      INSERT INTO memory_search_index (rowid, text) VALUES (NEW.fact_no * 2, NEW.text);
    END
  `;
  yield* sql`
    CREATE TRIGGER memory_fact_search_update AFTER UPDATE OF text ON memory_fact BEGIN
      DELETE FROM memory_search_index WHERE rowid = OLD.fact_no * 2;
      INSERT INTO memory_search_index (rowid, text) VALUES (NEW.fact_no * 2, NEW.text);
    END
  `;
  yield* sql`
    CREATE TRIGGER memory_fact_search_delete AFTER DELETE ON memory_fact BEGIN
      DELETE FROM memory_search_index WHERE rowid = OLD.fact_no * 2;
    END
  `;
});
