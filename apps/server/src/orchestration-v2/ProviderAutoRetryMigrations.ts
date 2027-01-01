import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

const run = Migrator.make({});

const autoRetryIndex = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The automatic provider retry sweep reads only threads that carry pending retry state.
  // Keep this predicate identical to ProjectionStore's auto-retry candidate filter.
  // Databases that recorded this index as migration 182 already have it.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_auto_retry_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN
        json_extract(payload_json, '$.autoRetry') IS NOT NULL
        ELSE 0 END
  `;
});

/**
 * Automatic retry keeps its own ledger instead of a numbered entry in `persistence/Migrations.ts`.
 * Builds refuse a database that records a migration they do not know, so an id taken there stops
 * the server once upstream uses the same number.
 */
export const runProviderAutoRetryMigrations = run({
  table: "t3_provider_auto_retry_migrations",
  loader: Effect.succeed([[1, "ProviderAutoRetryIndex", Effect.succeed(autoRetryIndex)]]),
});
