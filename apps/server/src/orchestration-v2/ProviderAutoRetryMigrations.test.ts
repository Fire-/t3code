import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "../persistence/Migrations.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { runProviderAutoRetryMigrations } from "./ProviderAutoRetryMigrations.ts";

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const record182 = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (182, ${name})`;
  });

const tempDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return path.join(yield* fs.makeTempDirectoryScoped({ prefix: "t3-auto-retry-db-" }), "t3.sqlite");
});

const write = <A, E>(dbPath: string, effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

const start = (dbPath: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runProviderAutoRetryMigrations;
    const indexes = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_schema
      WHERE name = 'orchestration_v2_projection_threads_auto_retry_idx'
    `;
    const ledger = yield* sql<{ readonly name: string }>`
      SELECT name FROM t3_provider_auto_retry_migrations
    `;
    return {
      history: yield* history,
      indexes: indexes.length,
      ledger: ledger.map(({ name }) => name),
    };
  }).pipe(Effect.provide(Sqlite.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer))));

const started = {
  history: migrationManifest,
  indexes: 1,
  ledger: ["ProviderAutoRetryIndex"],
};

// An earlier build of this overlay: its index sits where upstream's 182 belongs.
const migrateWithRetiredRow = Effect.gen(function* () {
  yield* runMigrations({ toMigrationInclusive: 181 });
  yield* runProviderAutoRetryMigrations;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE t3_provider_auto_retry_migrations`;
  yield* record182("ProviderAutoRetryIndex");
});

it.effect.each([
  { state: "a fresh database", prepare: Effect.void },
  { state: "a database fully migrated without automatic retry", prepare: runMigrations() },
  { state: "a database that recorded the index as migration 182", prepare: migrateWithRetiredRow },
])("starts twice on $state", ({ prepare }) =>
  Effect.gen(function* () {
    const dbPath = yield* tempDatabase;
    yield* write(dbPath, prepare);
    assert.deepStrictEqual(yield* start(dbPath), started);
    assert.deepStrictEqual(yield* start(dbPath), started);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps a 182 row with any other name", () =>
  Effect.gen(function* () {
    const dbPath = yield* tempDatabase;
    yield* write(
      dbPath,
      runMigrations({ toMigrationInclusive: 181 }).pipe(Effect.andThen(record182("SomeoneElses"))),
    );
    const error = yield* Effect.flip(start(dbPath));
    assert.include(error.message, "SomeoneElses");
    assert.deepStrictEqual((yield* write(dbPath, history)).at(-1), [182, "SomeoneElses"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
