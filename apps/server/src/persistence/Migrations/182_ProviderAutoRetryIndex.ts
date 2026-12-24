import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The automatic provider retry sweep reads only threads that carry pending retry state.
  // Keep this predicate identical to ProjectionStore's auto-retry candidate filter.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_auto_retry_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN
        json_extract(payload_json, '$.autoRetry') IS NOT NULL
        ELSE 0 END
  `;
});
