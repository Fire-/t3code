import { assert, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { makeWith, type TermSourceMessage } from "./ConversationTerms.ts";

const payload = (text: string, extra = "") => `{"text":"${text}","createdBy":"user"${extra}}`;

it.effect("counts recent history, then each finished message as it arrives", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, deleted_at TEXT)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, role TEXT NOT NULL, streaming INTEGER NOT NULL, created_at TEXT NOT NULL, payload_json TEXT NOT NULL, search_text TEXT)`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('a', 'p', NULL), ('b', 'p', NULL), ('gone', 'p', '1970-01-01T00:00:00.000Z')`;
      const now = yield* DateTime.now;
      const daysAgo = (days: number) => DateTime.formatIso(DateTime.subtract(now, { days }));
      const rows: Array<readonly [string, string, string, number, string, string]> = [
        ["m1", "a", "user", 0, daysAgo(1), payload("We tried Deepgram today.")],
        ["m2", "a", "assistant", 0, daysAgo(1), payload("Deepgram beats Parakeet here.")],
        ["m3", "gone", "user", 0, daysAgo(1), payload("Moondream works.")],
        ["m4", "gone", "user", 0, daysAgo(1), payload("Moondream again.")],
        ["m5", "a", "user", 0, daysAgo(200), payload("Kestrel works.")],
        ["m6", "a", "user", 0, daysAgo(200), payload("Kestrel again.")],
        ["m7", "a", "user", 1, daysAgo(1), payload("Inkling works.")],
        ["m8", "a", "user", 1, daysAgo(1), payload("Inkling again.")],
        ["m9", "a", "user", 0, daysAgo(1), payload("Zephyr runs.", ',"workflowScript":true')],
        ["m10", "a", "user", 0, daysAgo(1), payload("Zephyr again.", ',"workflowScript":true')],
      ];
      for (const [id, thread, role, streaming, createdAt, json] of rows) {
        yield* sql`INSERT INTO orchestration_v2_projection_messages VALUES (${id}, ${thread}, ${role}, ${streaming}, ${createdAt}, ${json}, NULL)`;
      }

      const message = (id: string, text: string, streaming: boolean): TermSourceMessage => ({
        id: MessageId.make(id),
        threadId: ThreadId.make("b"),
        role: "user",
        text,
        streaming,
        createdAt: now,
        createdBy: "user",
      });
      const start = yield* Deferred.make<void>();
      const counted = yield* Deferred.make<void>();
      const live = Stream.unwrap(
        Deferred.await(start).pipe(
          Effect.as(
            Stream.make(
              message("m11", "Para", true),
              message("m11", "Parakeet [docs](https://example.com) works", false),
            ),
          ),
        ),
      ).pipe(Stream.ensuring(Deferred.succeed(counted, undefined)));
      const terms = yield* makeWith(live);
      yield* terms.ready;
      assert.deepStrictEqual(yield* terms.top({ threadId: ThreadId.make("a"), limit: 10 }), [
        "Deepgram",
      ]);

      yield* Deferred.succeed(start, undefined);
      yield* Deferred.await(counted);
      const ranked = yield* terms.top({ threadId: ThreadId.make("b"), limit: 10 });
      assert.deepStrictEqual(ranked, ["Parakeet", "Deepgram"]);
    }),
  ).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
