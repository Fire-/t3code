import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { plainSearchText } from "../../orchestration-v2/messageSearchIndex.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../../serverActivation.ts";
import commonWords from "./commonWords.json" with { type: "json" };
import { makeCommonWords, makeTermScores } from "./termScoring.ts";

// At the slowest half-life, a message older than this weighs under 5%.
const HISTORY_DAYS = 90;
const BATCH_SIZE = 1000;
// Words the user only read count less than words they wrote, which they are likelier to say.
const READ_WEIGHT = 0.4;

export type TermSourceMessage = Pick<
  OrchestrationV2ConversationMessage,
  "id" | "threadId" | "role" | "text" | "streaming" | "createdAt" | "createdBy" | "workflowScript"
>;

/** Names and jargon from recent conversations, for dictation to spell the way the user does. */
export class ConversationTerms extends Context.Service<
  ConversationTerms,
  {
    /** Strongest first, favoring the thread and then its project; empty until history loads. */
    readonly top: (input: {
      readonly threadId?: ThreadId | undefined;
      /** For a thread the server does not know yet, such as an unsent draft. */
      readonly projectId?: ProjectId | undefined;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<string>>;
    /** Resolves once recent history has been counted. */
    readonly ready: Effect.Effect<void>;
  }
>()("t3/speech/vocabulary/ConversationTerms") {}

interface HistoryRow {
  readonly rowId: number;
  readonly messageId: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly role: string;
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly text: string | null;
}

const weightOf = (role: string, createdBy: string | null) =>
  role === "user" && (createdBy ?? "user") === "user" ? 1 : READ_WEIGHT;

/** Counts history in the background, then every finished message from `messages`. */
export const makeWith = Effect.fn("ConversationTerms.makeWith")(function* <E>(
  messages: Stream.Stream<TermSourceMessage, E>,
) {
  const sql = yield* SqlClient.SqlClient;
  const terms = makeTermScores(makeCommonWords(commonWords.words.split(" ")));
  const threadProjects = new Map<string, string>();
  const ready = yield* Deferred.make<void>();

  const projectOf = Effect.fn("ConversationTerms.projectOf")(function* (threadId: string) {
    const known = threadProjects.get(threadId);
    if (known !== undefined) return known;
    const rows = yield* sql<{ readonly projectId: string }>`
      SELECT project_id AS projectId FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId} AND deleted_at IS NULL`;
    const projectId = rows[0]?.projectId;
    if (projectId !== undefined) threadProjects.set(threadId, projectId);
    return projectId;
  });

  // Row order is enough: decay does not depend on the order messages are counted in.
  const loadHistory = Effect.gen(function* () {
    const since = DateTime.formatIso(
      DateTime.subtract(yield* DateTime.now, { days: HISTORY_DAYS }),
    );
    let after = 0;
    let rows: ReadonlyArray<HistoryRow>;
    do {
      rows = yield* sql<HistoryRow>`
        SELECT m.rowid AS rowId, m.message_id AS messageId, m.thread_id AS threadId,
          t.project_id AS projectId, m.role AS role,
          json_extract(m.payload_json, '$.createdBy') AS createdBy, m.created_at AS createdAt,
          COALESCE(m.search_text, json_extract(m.payload_json, '$.text')) AS text
        FROM orchestration_v2_projection_messages AS m
        JOIN orchestration_v2_projection_threads AS t ON t.thread_id = m.thread_id
        WHERE m.rowid > ${after} AND m.role IN ('user', 'assistant') AND m.streaming = 0
          AND t.deleted_at IS NULL AND m.created_at >= ${since}
          AND COALESCE(json_extract(m.payload_json, '$.workflowScript'), 0) = 0
        ORDER BY m.rowid
        LIMIT ${BATCH_SIZE}`;
      for (const row of rows) {
        threadProjects.set(row.threadId, row.projectId);
        terms.add({
          messageId: row.messageId,
          threadId: row.threadId,
          projectId: row.projectId,
          weight: weightOf(row.role, row.createdBy),
          text: row.text ?? "",
          at: DateTime.toEpochMillis(DateTime.makeUnsafe(row.createdAt)),
        });
      }
      after = rows.at(-1)?.rowId ?? after;
      yield* Effect.yieldNow;
    } while (rows.length === BATCH_SIZE);
  });

  const count = Effect.fn("ConversationTerms.count")(function* (message: TermSourceMessage) {
    if (message.streaming || message.role === "system" || message.workflowScript) return;
    if (terms.has(message.id)) return;
    const projectId = yield* projectOf(message.threadId);
    if (projectId === undefined) return;
    terms.add({
      messageId: message.id,
      threadId: message.threadId,
      projectId,
      weight: weightOf(message.role, message.createdBy),
      text: plainSearchText(message.text),
      at: DateTime.toEpochMillis(message.createdAt),
    });
  });

  yield* forkParked(
    Stream.runForEach(messages, (message) =>
      count(message).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("speech.conversation-terms.count-failed", { cause }),
        ),
      ),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("speech.conversation-terms.stream-failed", { cause }),
      ),
    ),
  );
  yield* forkParked(
    loadHistory.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("speech.conversation-terms.load-failed", { cause }),
      ),
      Effect.ensuring(Deferred.succeed(ready, undefined)),
    ),
  );

  const top = Effect.fn("ConversationTerms.top")(function* (input: {
    readonly threadId?: ThreadId | undefined;
    readonly projectId?: ProjectId | undefined;
    readonly limit: number;
  }) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const threadProject =
      input.threadId === undefined
        ? undefined
        : yield* projectOf(input.threadId).pipe(Effect.orElseSucceed(() => undefined));
    return terms.top({
      threadId: input.threadId,
      projectId: threadProject ?? input.projectId,
      now,
      limit: input.limit,
    });
  });

  return ConversationTerms.of({ top, ready: Deferred.await(ready) });
});

const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  return yield* makeWith(
    orchestrator.streamDomainEvents.pipe(
      Stream.filterMap((event) =>
        event.type === "message.updated" ? Result.succeed(event.payload) : Result.failVoid,
      ),
    ),
  );
});

export const layer = Layer.effect(ConversationTerms, make);
