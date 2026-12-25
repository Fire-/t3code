import { assert, describe, it } from "@effect/vitest";
import { type MemoryFactRef } from "@t3tools/contracts/memory";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { checkMigrations } from "../persistence/Migrations.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { runMemoryMigrations } from "./MemoryMigrations.ts";
import * as MemoryStore from "./MemoryStore.ts";
import { hideEmails, looksSecret } from "./memoryText.ts";

const here = ProjectId.make("here");
const other = ProjectId.make("other");
const hidden = ProjectId.make("hidden");
const deleted = ProjectId.make("deleted");

const seedProjects = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const id of [here, other, hidden, deleted]) {
      yield* sql`INSERT INTO projection_projects ${sql.insert({
        project_id: id,
        title: id,
        workspace_root: `/tmp/${id}`,
        scripts_json: "[]",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
        deleted_at: id === deleted ? "2026-01-02T00:00:00.000Z" : null,
      })}`;
    }
  }),
);

const layerWith = (
  prepare: Layer.Layer<never, SqlError.SqlError, SqlClient.SqlClient> = Layer.empty,
) =>
  MemoryStore.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ProjectStore.layer,
        ServerSettings.layerTest({
          projectSettingsOverrides: { [hidden]: { agentMemory: "off" } },
        }),
      ),
    ),
    Layer.provideMerge(prepare),
    Layer.provideMerge(seedProjects),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.orDie,
  );

const add = (home: ProjectId | null, text: string, pinned = false) =>
  MemoryStore.MemoryStore.pipe(
    Effect.flatMap((store) => store.addFact({ home, text, pinned, createdBy: "agent" })),
  );

const find = (query: string, scope: "project" | "global" | "all" = "project") =>
  MemoryStore.MemoryStore.pipe(
    Effect.flatMap((store) => store.search({ query, scope, projectId: here })),
    Effect.map(({ facts }) => facts.map(({ text, status }) => `${status}: ${text}`)),
  );

describe("MemoryStore", () => {
  it.effect("keeps its own ledger, so the database still passes T3's migration check", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* add(null, "Kept across a second run");
      assert.deepStrictEqual(yield* runMemoryMigrations, []);
      yield* checkMigrations();
      const ledger = yield* sql<{ name: string }>`SELECT name FROM t3_memory_migrations`;
      assert.deepStrictEqual(
        ledger.map(({ name }) => name),
        ["MemoryFacts", "MemoryTimeline"],
      );
      const main = yield* sql`SELECT 1 FROM effect_sql_migrations WHERE name LIKE 'Memory%'`;
      assert.strictEqual(main.length, 0);
      assert.deepStrictEqual(yield* find("second run"), ["active: Kept across a second run"]);
    }).pipe(Effect.provide(layerWith())),
  );

  it.effect("turns itself off instead of failing startup when its migration fails", () =>
    Effect.gen(function* () {
      const store = yield* MemoryStore.MemoryStore;
      const error = yield* store
        .addFact({ home: null, text: "x", createdBy: "user" })
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "MemoryUnavailableError");
      assert.strictEqual(yield* store.mode(here), "full");
    }).pipe(
      Effect.provide(
        layerWith(
          Layer.effectDiscard(
            SqlClient.SqlClient.pipe(
              Effect.flatMap((sql) => sql`CREATE TABLE memory_fact (taken INTEGER)`),
            ),
          ),
        ),
      ),
    ),
  );

  it.effect("limits a fact to 180 bytes, not characters, after tidying it to one line", () =>
    Effect.gen(function* () {
      const tidy = yield* add(null, "  two\n\tlines \u2028 here ");
      assert.strictEqual(tidy.text, "two lines here");
      assert.strictEqual((yield* add(null, "é".repeat(90))).text.length, 90);
      const long = yield* add(null, "é".repeat(90) + "a").pipe(Effect.flip);
      assert.deepInclude(long, { _tag: "MemoryFactSizeError", bytes: 181 });
      const empty = yield* add(null, " \n ").pipe(Effect.flip);
      assert.deepInclude(empty, { _tag: "MemoryFactSizeError", bytes: 0 });
    }).pipe(Effect.provide(layerWith())),
  );

  it.effect("returns the existing fact for a repeat in the same place", () =>
    Effect.gen(function* () {
      const first = yield* add(here, "Use pnpm");
      assert.strictEqual((yield* add(here, "Use  pnpm")).id, first.id);
      assert.notStrictEqual((yield* add(other, "Use pnpm")).id, first.id);
      assert.notStrictEqual((yield* add(null, "Use pnpm")).id, first.id);
    }).pipe(Effect.provide(layerWith())),
  );

  it.effect("lets one of two threads replace a fact and tells the other the new id", () =>
    Effect.gen(function* () {
      const store = yield* MemoryStore.MemoryStore;
      const old = yield* add(here, "Build with make", true);
      const replace = (text: string) =>
        store
          .replaceFact({ id: old.id, text, projectId: here, createdBy: "agent" })
          .pipe(Effect.result);
      const results = yield* Effect.all([replace("Build with vp"), replace("Build with just")], {
        concurrency: 2,
      });
      const won = results.flatMap((result) => (result._tag === "Success" ? [result.success] : []));
      const lost = results.flatMap((result) => (result._tag === "Failure" ? [result.failure] : []));
      assert.strictEqual(won.length, 1);
      assert.deepInclude(won[0], { scope: "project", projectId: here, pinned: true });
      assert.deepInclude(lost[0], {
        _tag: "MemoryFactInactiveError",
        status: "superseded",
        replacement: won[0]!.id,
      });
      assert.deepStrictEqual(
        (yield* store.activeFacts(here)).map(({ id }) => id),
        won.map(({ id }) => id),
      );
    }).pipe(Effect.provide(layerWith())),
  );

  it.effect("merges a replacement into an active fact that already says the same", () =>
    Effect.gen(function* () {
      const store = yield* MemoryStore.MemoryStore;
      const kept = yield* add(here, "Deploys run on Friday");
      const old = yield* add(here, "Deploys run on Thursday");
      const replace = (id: MemoryFactRef, text: string) =>
        store.replaceFact({ id, text, projectId: here, createdBy: "agent" });
      assert.strictEqual((yield* replace(old.id, old.text)).id, old.id);
      assert.strictEqual((yield* replace(old.id, kept.text)).id, kept.id);
      assert.deepStrictEqual(
        (yield* store.activeFacts(here)).map(({ id }) => id),
        [kept.id],
      );
    }).pipe(Effect.provide(layerWith())),
  );

  it.effect("does not let a project change or see another project's fact", () =>
    Effect.gen(function* () {
      const store = yield* MemoryStore.MemoryStore;
      const theirs = yield* add(other, "Belongs elsewhere");
      const missing = "F999" as MemoryFactRef;
      for (const id of [theirs.id, missing]) {
        const forget = yield* store.archiveFact({ id, projectId: here }).pipe(Effect.flip);
        const replace = yield* store
          .replaceFact({ id, text: "Taken over", projectId: here, createdBy: "agent" })
          .pipe(Effect.flip);
        assert.strictEqual(forget._tag, "MemoryFactNotFoundError");
        assert.strictEqual(replace._tag, "MemoryFactNotFoundError");
      }
      assert.strictEqual((yield* store.activeFacts(other)).length, 1);
    }).pipe(Effect.provide(layerWith())),
  );

  const searchable = Effect.gen(function* () {
    const store = yield* MemoryStore.MemoryStore;
    const fact = yield* add(here, "Release notes live in the wiki");
    yield* store.editFact({
      id: fact.id,
      home: here,
      text: "Changelog is generated",
      pinned: false,
    });
    assert.deepStrictEqual(yield* find("wiki"), []);
    assert.deepStrictEqual(yield* find("CHANGELOG"), ["active: Changelog is generated"]);

    yield* store.archiveFact({ id: fact.id, reason: "moved", projectId: here });
    const active = yield* add(here, "The changelog has a new home");
    assert.deepStrictEqual(yield* find("changelog"), [
      "active: The changelog has a new home",
      "archived: Changelog is generated",
    ]);

    yield* store.restoreFact(fact.id);
    assert.deepStrictEqual(
      (yield* store.activeFacts(here)).map(({ id }) => id),
      [active.id, fact.id].toSorted().toReversed(),
    );

    yield* store.deleteFact({ id: fact.id, removeFromOpenThreads: false });
    assert.deepStrictEqual(yield* find("changelog"), ["active: The changelog has a new home"]);

    // Every word first, then any word; quotes and wildcards are plain text.
    yield* add(null, `Say "100%_done" when CI is green`);
    assert.deepStrictEqual(yield* find(`"100%_done"`), [
      `active: Say "100%_done" when CI is green`,
    ]);
    assert.deepStrictEqual(yield* find("changelog unicorn"), [
      "active: The changelog has a new home",
    ]);
    assert.deepStrictEqual(yield* find("CI"), [`active: Say "100%_done" when CI is green`]);
    assert.deepStrictEqual(yield* find("%"), [`active: Say "100%_done" when CI is green`]);
    assert.deepStrictEqual(yield* find("   "), []);
  });

  it.effect("keeps search correct through edit, archive, restore and delete", () =>
    searchable.pipe(Effect.provide(layerWith())),
  );

  const leaf = Effect.fnUntraced(function* (home: ProjectId, text: string) {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO memory_project (project_id) VALUES (${home}) ON CONFLICT DO NOTHING`;
    yield* sql`
      INSERT INTO memory_node (project_no, start_leaf, span, state, text, first_date, last_date,
        ended_at, thread_id, first_run, last_run, created_at)
      SELECT project_no, 0, 1, 'ready', ${text}, '2026-11-01', '2026-11-02',
        '2026-11-02T00:00:00.000Z', ${`thread-${home}`}, 1, 2, '2026-11-02T00:00:00.000Z'
      FROM memory_project WHERE project_id = ${home}
    `;
  });

  const findThreads = (query: string, scope: "project" | "global" | "all") =>
    MemoryStore.MemoryStore.pipe(
      Effect.flatMap((store) => store.search({ query, scope, projectId: here })),
      Effect.map(({ leaves }) => leaves.map(({ projectId, text }) => `${projectId}: ${text}`)),
    );

  const searchableTimeline = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const settings = yield* ServerSettings.ServerSettingsService;
    for (const home of [here, other, hidden, deleted]) {
      yield* leaf(home, `Moved retries to a queue in ${home}`);
    }
    assert.deepStrictEqual(yield* findThreads("retries", "global"), []);
    assert.deepStrictEqual(yield* findThreads("retries", "project"), [
      "here: Moved retries to a queue in here",
    ]);
    assert.deepStrictEqual((yield* findThreads("retries", "all")).toSorted(), [
      "here: Moved retries to a queue in here",
      "other: Moved retries to a queue in other",
    ]);
    // A fact with every word outranks entries with only one of them.
    yield* add(here, "Retries stop after a day");
    assert.deepStrictEqual(yield* findThreads("retries day", "project"), []);

    yield* settings.updateSettings({
      projectSettingsOverrides: { [other]: { agentMemory: "facts" } },
    });
    assert.lengthOf(yield* findThreads("queue", "all"), 1);
    yield* sql`UPDATE memory_node SET state = 'deleted', text = NULL`;
    assert.deepStrictEqual(yield* findThreads("queue", "all"), []);
  });

  it.effect("finds timeline entries of projects that keep a timeline", () =>
    searchableTimeline.pipe(Effect.provide(layerWith())),
  );
  it.effect("searches the same way on an SQLite without the index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TRIGGER memory_fact_search_insert`;
      yield* sql`DROP TRIGGER memory_fact_search_update`;
      yield* sql`DROP TRIGGER memory_fact_search_delete`;
      yield* sql`DROP TRIGGER memory_node_search_insert`;
      yield* sql`DROP TRIGGER memory_node_search_update`;
      yield* sql`DROP TRIGGER memory_node_search_delete`;
      yield* sql`DROP TABLE memory_search_index`;
      yield* searchable.pipe(
        Effect.andThen(searchableTimeline),
        // Rebuilt over the same database, as after a restart.
        Effect.provide(Layer.fresh(MemoryStore.layer)),
      );
    }).pipe(Effect.provide(layerWith())),
  );

  it.effect("finds other projects only when asked, and never a hidden or deleted one", () =>
    Effect.gen(function* () {
      yield* add(null, "shared rule: global");
      for (const id of [here, other, hidden, deleted]) yield* add(id, `shared rule: ${id}`);
      const texts = (scope: "project" | "global" | "all") =>
        find("shared rule", scope).pipe(Effect.map((found) => found.toSorted()));
      assert.deepStrictEqual(yield* texts("global"), ["active: shared rule: global"]);
      assert.deepStrictEqual(yield* texts("project"), [
        "active: shared rule: global",
        "active: shared rule: here",
      ]);
      assert.deepStrictEqual(yield* texts("all"), [
        "active: shared rule: global",
        "active: shared rule: here",
        "active: shared rule: other",
      ]);
    }).pipe(Effect.provide(layerWith())),
  );

  it.effect("deletes a fact with every version it replaced, and never reuses an id", () =>
    Effect.gen(function* () {
      const store = yield* MemoryStore.MemoryStore;
      const replace = (id: MemoryFactRef, text: string) =>
        store.replaceFact({ id, text, projectId: here, createdBy: "agent" });
      const unrelated = yield* add(here, "Stays");
      const v1 = yield* add(here, "Version one");
      const v2 = yield* replace(v1.id, "Version two");
      const v3 = yield* replace(v2.id, "Version three");
      const gone = yield* store.deleteFact({ id: v3.id, removeFromOpenThreads: false });
      assert.deepStrictEqual(gone.toSorted(), [v1.id, v2.id, v3.id]);
      assert.deepStrictEqual(
        (yield* store.listFacts()).map(({ id }) => id),
        [unrelated.id],
      );
      assert.notInclude(gone, (yield* add(here, "Fresh")).id);
    }).pipe(Effect.provide(layerWith())),
  );

  it.effect("refuses a secret without repeating it, unless a person insists", () =>
    Effect.gen(function* () {
      const store = yield* MemoryStore.MemoryStore;
      const text = "deploy token=hunter2hunter2";
      const refused = yield* store
        .addFact({ home: null, text, createdBy: "agent" })
        .pipe(Effect.flip);
      assert.strictEqual(refused._tag, "MemoryFactSecretError");
      assert.notInclude(refused.message, "hunter2");
      const saved = yield* store.addFact({
        home: null,
        text,
        createdBy: "user",
        allowSecret: true,
      });
      assert.strictEqual(saved.text, text);
      // The length limit would cut this key to a part too short to recognize.
      const reason = ["x".repeat(185), " ghp", "_0123456789abcdefghij"].join("");
      const kept = yield* store.archiveFact({ id: saved.id, reason }).pipe(Effect.flip);
      assert.strictEqual(kept._tag, "MemoryFactSecretError");
    }).pipe(Effect.provide(layerWith())),
  );

  it.effect("streams the list again after a change", () =>
    Effect.gen(function* () {
      const store = yield* MemoryStore.MemoryStore;
      const subscribed = yield* Deferred.make<void>();
      const seen = yield* store.subscribeFacts().pipe(
        Stream.tap(() => Deferred.succeed(subscribed, undefined)),
        Stream.takeUntil((facts) => facts.length > 0),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);
      const fact = yield* store.addFact({
        home: here,
        text: "Seen live",
        createdBy: "agent",
        sourceThreadId: ThreadId.make("thread-1"),
      });
      assert.deepStrictEqual((yield* Fiber.join(seen)).at(-1), [fact]);
    }).pipe(Effect.provide(layerWith())),
  );
});

describe("looksSecret", () => {
  // Prefix and rest are apart so secret scanners do not flag this file.
  it.each([
    ["-----BEGIN OPENSSH ", "PRIVATE KEY-----", true],
    ["ghp", "_0123456789abcdefghij", true],
    ["github", "_pat_0123456789abcdefghij", true],
    ["sk", "-ant-api03-0123456789abcdef", true],
    ["xoxb", "-1234567890-abcdef", true],
    ["AKIA", "IOSFODNN7EXAMPLE", true],
    ["eyJhbGciOiJIUzI1NiJ9", ".eyJzdWIiOiIxIn0.sig", true],
    ["PASSWORD", " = 'hunter2'", true],
    ["The staging password", ": hunter2", true],
    ['{"password"', ': "hunter2"}', true],
    ["postgres", "://user:pass@host/db", true],
    ["Cache is at redis", "://:s3cret@10.0.0.4:6379", true],
    ["Authorization: Bearer ", "0123456789abcdef0123", true],
    ["sk_live", "_0123456789abcdefghij", true],
    ["rk_live", "_0123456789abcdefghij", true],
    ["AIza", "SyA0123456789abcdefghijklmnopqrstuv", true],
    ["npm", "_0123456789abcdefghijABCDEFGHIJ012345", true],
    ["glpat", "-0123456789abcdefghij", true],
    ["hf", "_abcdefghijklmnopqrstuvwxyzABCDEFGH", true],
    ["api_key", "=0123456789abcdef0123", true],
    ["The X-API-Key", ": `3f2b1c4d-0000-4000-8000-000000000000`", true],
    ["Pass the key as ", "token=$TOKEN or password=<yours>", false],
    ["Set `token=`, ", "and check token === null first", false],
    ["The task-runner-configuration-file ", "is in the token folder", false],
    ["Password: ", "kept in 1Password, 12 characters at least", false],
    ["password: ", "argon2id hashes; password: 1Password vault", false],
    ["Design token: ", "color-sidebar-primary-500", false],
    ["Use bearer ", "tokens; Authorization: Bearer $API_TOKEN", false],
    ["api_key=", "process.env.OPENAI_API_KEY, apiKey: string", false],
    ["Dev runs at http", "://localhost:3000/@fire and http://localhost:3000?to=a@b.co", false],
    ["Clone ssh", "://git@github.com/acme/app or git@github.com:acme/app.git", false],
    ["postgres", "://user:$PGPASSWORD@host or postgres://user:<password>@host", false],
    ["Set npm", "_config_registry and npm_package_config_very_long_setting_name", false],
    ["GitLab tokens start with glpat", "-, as in glpat-<token>", false],
    ["Use hf", "_hub_download and hf_transfer for large files", false],
    ["Fixed in 3fcb64ee501, ", "3fcb64ee501a2b3c4d5e6f708192a3b4c5d6e7f8", false],
    ["sha256:", "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", false],
  ])("%s", (prefix, rest, expected) => {
    assert.strictEqual(looksSecret(prefix + rest), expected);
  });
});

describe("hideEmails", () => {
  it.each([
    ["Added jane.doe@example.com as alert recipient", "Added [email] as alert recipient"],
    ["Mail <a+b@mail.example.co.uk>, x_1@163.com.", "Mail <[email]>, [email]."],
    ["Owner: jürgen@müller.de: approved", "Owner: [email]: approved"],
    ["See mailto:jane@example.com?subject=Hi", "See mailto:[email]?subject=Hi"],
    [
      "legit@example.com pushed to git@github.com:acme/app",
      "[email] pushed to git@github.com:acme/app",
    ],
    ["Remote is git@github.com:fire-/t3code"],
    ["git@github.com needs a key; clone ssh://fire@example.com/app"],
    ["Copied to deploy@build.example.com:srv/app and me@nas.local:~/app"],
    ["Pinned lodash@4.17.21, effect@4.0.0-beta.88 and @effect/vitest@4.0.0-beta.88.patch"],
    ["Added logo@2x.png, pinged @fire and set user@localhost"],
  ])("%s", (text, expected = text) => {
    assert.strictEqual(hideEmails(text), expected);
  });
});
