import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";

import facts from "./migrations/001_MemoryFacts.ts";
import timeline from "./migrations/002_MemoryTimeline.ts";

const run = Migrator.make({});

/**
 * Memory keeps its own ledger instead of a numbered entry in `persistence/Migrations.ts`. Builds
 * refuse a database that records a migration they do not know, so an id taken here would stop the
 * server once upstream uses the same number.
 */
export const runMemoryMigrations = run({
  table: "t3_memory_migrations",
  loader: Effect.succeed([
    [1, "MemoryFacts", Effect.succeed(facts)],
    [2, "MemoryTimeline", Effect.succeed(timeline)],
  ]),
});
