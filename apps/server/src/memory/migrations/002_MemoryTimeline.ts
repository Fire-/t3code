import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * `N8+4` is the node with `start_leaf = 8` and `span = 4`. A leaf (`span = 1`) sums up some runs of
 * one thread, and a parent sums up its two halves. Rows that still need work are the queue: a
 * thread's `due_at` for leaves, `pending` for parents. Both survive a restart.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE memory_thread (
      thread_id TEXT PRIMARY KEY,
      project_no INTEGER NOT NULL,
      covered_through INTEGER NOT NULL DEFAULT 0,
      due_at TEXT,
      attempts INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE INDEX memory_thread_due_idx ON memory_thread (due_at) WHERE due_at IS NOT NULL
  `;
  yield* sql`
    CREATE TABLE memory_node (
      node_id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_no INTEGER NOT NULL,
      start_leaf INTEGER NOT NULL CHECK (start_leaf >= 0),
      span INTEGER NOT NULL CHECK (span > 0 AND (span & (span - 1)) = 0),
      state TEXT NOT NULL CHECK (state IN ('pending', 'ready', 'deleted')),
      text TEXT CHECK (text IS NULL OR length(CAST(text AS BLOB)) BETWEEN 1 AND 200),
      first_date TEXT NOT NULL,
      last_date TEXT NOT NULL,
      ended_at TEXT NOT NULL,
      thread_id TEXT,
      first_run INTEGER,
      last_run INTEGER,
      written_by TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at TEXT,
      created_at TEXT NOT NULL,
      CHECK (start_leaf % span = 0),
      CHECK ((state = 'ready') = (text IS NOT NULL)),
      CHECK ((span = 1) = (thread_id IS NOT NULL)),
      CHECK (span > 1 OR (first_run IS NOT NULL AND last_run >= first_run)),
      UNIQUE (project_no, span, start_leaf)
    )
  `;
  // Deleted leaves stay as markers. A thread imported again after its deletion has the same id and
  // counts its runs from 1 again, so a marker must not claim them.
  yield* sql`
    CREATE UNIQUE INDEX memory_node_thread_range_idx
    ON memory_node (thread_id, last_run) WHERE span = 1 AND state = 'ready'
  `;
  yield* sql`
    CREATE INDEX memory_node_pending_idx
    ON memory_node (retry_at, span, node_id) WHERE state = 'pending'
  `;
  yield* sql`
    CREATE INDEX memory_node_latest_idx
    ON memory_node (project_no, ended_at DESC) WHERE span = 1 AND state = 'ready'
  `;

  // Absent when this SQLite lacks the FTS5 options, as in the first migration.
  const indexed = yield* sql`SELECT 1 FROM sqlite_master WHERE name = 'memory_search_index'`;
  if (indexed.length === 0) return;
  // Only leaves are searchable; a parent repeats what they say.
  yield* sql`
    CREATE TRIGGER memory_node_search_insert AFTER INSERT ON memory_node
    WHEN NEW.span = 1 AND NEW.text IS NOT NULL BEGIN
      INSERT INTO memory_search_index (rowid, text) VALUES (NEW.node_id * 2 + 1, NEW.text);
    END
  `;
  yield* sql`
    CREATE TRIGGER memory_node_search_update AFTER UPDATE OF text ON memory_node
    WHEN NEW.span = 1 BEGIN
      DELETE FROM memory_search_index WHERE rowid = OLD.node_id * 2 + 1;
      INSERT INTO memory_search_index (rowid, text)
        SELECT NEW.node_id * 2 + 1, NEW.text WHERE NEW.text IS NOT NULL;
    END
  `;
  yield* sql`
    CREATE TRIGGER memory_node_search_delete AFTER DELETE ON memory_node
    WHEN OLD.span = 1 BEGIN
      DELETE FROM memory_search_index WHERE rowid = OLD.node_id * 2 + 1;
    END
  `;
});
