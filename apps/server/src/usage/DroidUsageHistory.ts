import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export class DroidUsageHistoryReadError extends Schema.TaggedError<DroidUsageHistoryReadError>()(
  "DroidUsageHistoryReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read Droid turn usage from T3's database.";
  }
}

/** One Droid provider turn with the usage T3 recorded when it completed. */
export interface DroidTurnRow {
  readonly providerTurnId: string;
  readonly instanceId: string;
  readonly sessionId: string;
  readonly model: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  /** `turnTokenUsage` as JSON text; it holds the main agent's share only. */
  readonly usageJson: string | null;
}

/** A sub-agent Droid itself started (its Task tool), not a thread T3 delegated. */
export interface DroidSubagentRow {
  readonly subagentId: string;
  readonly instanceId: string;
  readonly childSessionId: string | null;
  readonly parentModel: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

/** The fields usage reads from a child session's settings file; every other field is dropped. */
export interface DroidChildSession {
  readonly model: string | null;
  readonly tokenUsage: unknown;
}

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const CHILD_INDEX_TTL_MS = 60_000;

export class DroidUsageHistory extends Context.Service<
  DroidUsageHistory,
  {
    readonly read: (input: {
      readonly sinceIso: string;
      readonly instanceIds: readonly string[];
    }) => Effect.Effect<
      {
        readonly turns: readonly DroidTurnRow[];
        readonly subagents: readonly DroidSubagentRow[];
      },
      DroidUsageHistoryReadError
    >;
    /** Child sessions by id under `<home>/.factory/sessions/<project>/<id>.settings.json`. */
    readonly readChildSessions: (
      home: string,
      requests: readonly { readonly id: string; readonly completed: boolean }[],
    ) => Effect.Effect<ReadonlyMap<string, DroidChildSession>>;
  }
>()("t3/usage/DroidUsageHistory") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const read = Effect.fn("DroidUsageHistory.read")(
    function* (input: { readonly sinceIso: string; readonly instanceIds: readonly string[] }) {
      if (input.instanceIds.length === 0) return { turns: [], subagents: [] };
      const ids = encodeIds([...input.instanceIds]);
      const turns = yield* sql<{
        readonly provider_turn_id: string;
        readonly instance_id: string;
        readonly session_id: string;
        readonly model: string | null;
        readonly started_at: string | null;
        readonly completed_at: string | null;
        readonly usage_json: string | null;
      }>`
      SELECT turn.provider_turn_id,
        COALESCE(attempt.provider_instance_id, run.provider_instance_id) AS instance_id,
        COALESCE(json_extract(attempt.payload_json, '$.nativeThreadId'), turn.thread_id) AS session_id,
        json_extract(run.payload_json, '$.modelSelection.model') AS model,
        turn.started_at,
        turn.completed_at,
        json_extract(turn.payload_json, '$.turnTokenUsage') AS usage_json
      FROM orchestration_v2_projection_provider_turns AS turn
      JOIN orchestration_v2_projection_run_attempts AS attempt
        ON attempt.attempt_id = turn.run_attempt_id
      JOIN orchestration_v2_projection_runs AS run
        ON run.run_id = attempt.run_id
      WHERE COALESCE(attempt.provider_instance_id, run.provider_instance_id) IN (
          SELECT value FROM json_each(${ids})
        )
        AND COALESCE(turn.completed_at, turn.started_at) >= ${input.sinceIso}
      ORDER BY COALESCE(turn.completed_at, turn.started_at), turn.provider_turn_id
    `.pipe(NodeSqliteClient.readOnly);
      // T3-delegated children (`app_owned`) are threads with their own provider turns above.
      const subagents = yield* sql<{
        readonly subagent_id: string;
        readonly instance_id: string;
        readonly child_session_id: string | null;
        readonly parent_model: string | null;
        readonly started_at: string | null;
        readonly completed_at: string | null;
      }>`
      SELECT sub.subagent_id,
        COALESCE(sub.provider_instance_id, run.provider_instance_id) AS instance_id,
        json_extract(sub.payload_json, '$.nativeTaskRef.nativeId') AS child_session_id,
        json_extract(run.payload_json, '$.modelSelection.model') AS parent_model,
        sub.started_at,
        sub.completed_at
      FROM orchestration_v2_projection_subagents AS sub
      LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = sub.run_id
      WHERE sub.origin = 'provider_native'
        AND COALESCE(sub.provider_instance_id, run.provider_instance_id) IN (
          SELECT value FROM json_each(${ids})
        )
        AND COALESCE(sub.completed_at, sub.started_at) >= ${input.sinceIso}
      ORDER BY COALESCE(sub.completed_at, sub.started_at), sub.subagent_id
    `.pipe(NodeSqliteClient.readOnly);
      return {
        turns: turns.map((row): DroidTurnRow => ({
          providerTurnId: row.provider_turn_id,
          instanceId: row.instance_id,
          sessionId: row.session_id,
          model: row.model,
          startedAt: row.started_at,
          completedAt: row.completed_at,
          usageJson: row.usage_json,
        })),
        subagents: subagents.map((row): DroidSubagentRow => ({
          subagentId: row.subagent_id,
          instanceId: row.instance_id,
          childSessionId: row.child_session_id,
          parentModel: row.parent_model,
          startedAt: row.started_at,
          completedAt: row.completed_at,
        })),
      };
    },
    Effect.mapError((cause) => new DroidUsageHistoryReadError({ cause })),
  );

  // A finished child session no longer changes, so its usage is read once.
  const finished = new Map<string, DroidChildSession>();
  const indexes = new Map<string, { readonly atMs: number; readonly paths: Map<string, string> }>();

  const indexSessions = Effect.fnUntraced(function* (root: string) {
    const paths = new Map<string, string>();
    const projects = yield* fileSystem.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
    for (const project of projects) {
      const dir = path.join(root, project);
      const names = yield* fileSystem.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
      for (const name of names) {
        if (name.endsWith(".settings.json")) {
          paths.set(name.slice(0, -".settings.json".length), path.join(dir, name));
        }
      }
    }
    return paths;
  });

  const readChildSessions = Effect.fn("DroidUsageHistory.readChildSessions")(function* (
    home: string,
    requests: readonly { readonly id: string; readonly completed: boolean }[],
  ) {
    const root = path.join(home, ".factory", "sessions");
    const result = new Map<string, DroidChildSession>();
    const pending = requests.filter(({ id }) => {
      const cached = finished.get(`${root}\0${id}`);
      if (cached !== undefined) result.set(id, cached);
      return cached === undefined;
    });
    if (pending.length === 0) return result;
    const nowMs = yield* Clock.currentTimeMillis;
    let index = indexes.get(root);
    if (
      index === undefined ||
      (nowMs - index.atMs > CHILD_INDEX_TTL_MS && pending.some(({ id }) => !index!.paths.has(id)))
    ) {
      index = { atMs: nowMs, paths: yield* indexSessions(root) };
      indexes.set(root, index);
    }
    for (const { id, completed } of pending) {
      const file = index.paths.get(id);
      if (file === undefined) continue;
      const text = yield* fileSystem.readFileString(file).pipe(Effect.option);
      if (text._tag === "None") continue;
      const parsed = decodeJson(text.value);
      if (parsed._tag === "None" || !Predicate.isObject(parsed.value)) continue;
      const session: DroidChildSession = {
        model: Predicate.isString(parsed.value.model) ? parsed.value.model : null,
        tokenUsage: parsed.value.tokenUsage,
      };
      result.set(id, session);
      if (completed) finished.set(`${root}\0${id}`, session);
    }
    return result;
  });

  return DroidUsageHistory.of({ read, readChildSessions });
});

export const layer = Layer.effect(DroidUsageHistory, make);
