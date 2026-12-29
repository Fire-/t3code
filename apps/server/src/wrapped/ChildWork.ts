/**
 * What Droid's Task children and Prime's RLM children ran, which T3 does not record, read from the
 * session files both keep. Also the usage of Prime turns that stored none. Only ids, model names,
 * times and token counts are read out of those files.
 */
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceConfig } from "@t3tools/contracts/providerInstance";
import type { ServerSettings as Settings } from "@t3tools/contracts/settings";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import { WRAPPED_FROM, WRAPPED_UNTIL } from "@t3tools/shared/wrappedEveryone";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";

const ChildDriver = Schema.Literals(["droid", "prime-agent"]);
type ChildDriver = typeof ChildDriver.Type;

const TokenCounts = Schema.Struct({
  /** Includes what the cache read and wrote, as T3's own turn usage does. */
  input: Schema.Number,
  cachedInput: Schema.Number,
  cacheCreation: Schema.Number,
  output: Schema.Number,
});
export type TokenCounts = typeof TokenCounts.Type;

const ChildRun = Schema.Struct({
  threadId: Schema.String,
  driver: ChildDriver,
  endedAt: Schema.Number,
  /** The model of the run that started the child. */
  parentModel: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  usage: Schema.NullOr(TokenCounts),
});
export type ChildRun = typeof ChildRun.Type;

/* Kept so a child stays counted after its session files are gone. */
const Ledger = Schema.fromJsonString(Schema.Record(Schema.String, ChildRun));
const decodeLedger = Schema.decodeUnknownOption(Ledger);
const encodeLedger = Schema.encodeEffect(Ledger);

const count = Schema.optionalKey(Schema.Number);

const decodeDroidSettings = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      model: Schema.optionalKey(Schema.String),
      inclusiveTokenUsage: Schema.optionalKey(
        Schema.Struct({
          inputTokens: count,
          outputTokens: count,
          cacheCreationTokens: count,
          cacheReadTokens: count,
        }),
      ),
    }),
  ),
);

const decodeDroidMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      message: Schema.Struct({ role: Schema.Literal("assistant"), modelId: Schema.String }),
    }),
  ),
);

/** `auto` is Droid's router, not a model. */
const realModel = (model: string | null | undefined) =>
  model === undefined || model === "auto" ? null : model;

/** The model that answered most of a Droid transcript. */
function transcriptModel(text: string): string | null {
  const replies = new Map<string, number>();
  for (const line of text.split("\n")) {
    if (!line.includes('"modelId"')) continue;
    const id = Option.getOrUndefined(decodeDroidMessage(line))?.message.modelId;
    if (id) replies.set(id, (replies.get(id) ?? 0) + 1);
  }
  return [...replies].sort(([, a], [, b]) => b - a)[0]?.[0] ?? null;
}

const decodePrimeEntry = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.String,
      timestamp: Schema.optionalKey(Schema.String),
      message: Schema.optionalKey(
        Schema.Struct({
          role: Schema.optionalKey(Schema.String),
          model: Schema.optionalKey(Schema.String),
          usage: Schema.optionalKey(
            Schema.Struct({ input: count, output: count, cacheRead: count, cacheWrite: count }),
          ),
        }),
      ),
    }),
  ),
);

const decodeRlmSubagent = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      model: Schema.optionalKey(Schema.Struct({ provider: Schema.String, modelId: Schema.String })),
    }),
  ),
);

/** One model reply in a Prime session. */
interface PrimeReply {
  readonly at: number;
  readonly model: string | null;
  readonly usage: TokenCounts;
}

interface PrimeSession {
  readonly startedAt: number | null;
  readonly replies: ReadonlyArray<PrimeReply>;
}

const addUsage = (left: TokenCounts, right: TokenCounts): TokenCounts => ({
  input: left.input + right.input,
  cachedInput: left.cachedInput + right.cachedInput,
  cacheCreation: left.cacheCreation + right.cacheCreation,
  output: left.output + right.output,
});

const totalUsage = (replies: ReadonlyArray<PrimeReply>): TokenCounts | null =>
  replies.length === 0 ? null : replies.map(({ usage }) => usage).reduce(addUsage);

const millis = (iso: string | null | undefined) => {
  const parsed = iso ? DateTime.make(iso) : Option.none();
  return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : null;
};

/* A turn's stored times can round a few seconds inside the reply that began or ended it. */
const TURN_SLACK_MS = 15_000;

/* A thread brought over from T3's first version names no Prime session, but was created with it. */
const SAME_START_MS = 1_000;

interface Turn {
  readonly id: string;
  readonly from: number;
  readonly to: number;
}

/** The usage of each wanted turn: the replies inside it, or just outside it and inside no other. */
function usageOfTurns(
  replies: ReadonlyArray<PrimeReply>,
  turns: ReadonlyArray<Turn>,
  wanted: ReadonlySet<string>,
) {
  const byTurn = new Map<string, TokenCounts>();
  for (const reply of replies) {
    const distance = (turn: Turn) => Math.max(turn.from - reply.at, reply.at - turn.to, 0);
    let nearest: Turn | undefined;
    for (const turn of turns) {
      if (distance(turn) > TURN_SLACK_MS) continue;
      if (nearest === undefined || distance(turn) < distance(nearest)) nearest = turn;
    }
    if (nearest === undefined || !wanted.has(nearest.id)) continue;
    const usage = byTurn.get(nearest.id);
    byTurn.set(nearest.id, usage ? addUsage(usage, reply.usage) : reply.usage);
  }
  return byTurn;
}

export class ChildWork extends Context.Service<
  ChildWork,
  {
    /** Every child Droid and Prime started for T3's threads this year. */
    readonly children: () => Effect.Effect<ReadonlyArray<ChildRun>>;
    /** Usage by provider turn id, for Prime turns that stored no token counts. */
    readonly turnUsage: () => Effect.Effect<ReadonlyMap<string, TokenCounts>>;
    /** Records each Droid or Prime child as it finishes, while its files are certainly there. */
    readonly start: () => Effect.Effect<void, never, Orchestrator.OrchestratorV2 | Scope.Scope>;
  }
>()("t3/wrapped/ChildWork") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* ServerSettings.ServerSettingsService;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const ledgerPath = path.join(stateDir, "wrapped-child-work.json");

  const readDirectory = (directory: string) =>
    fs.readDirectory(directory).pipe(Effect.orElseSucceed((): string[] => []));
  const readText = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));

  /** Where each configured account of `driver` keeps its sessions. */
  const homes = Effect.fn("ChildWork.homes")(function* () {
    const environment = yield* HostProcess.Environment;
    const home = yield* HostProcess.HomeDirectory;
    const instances: ReadonlyArray<ProviderInstanceConfig> = Object.values(
      yield* settings.getSettings.pipe(
        Effect.map((value) => value.providerInstances),
        Effect.orElseSucceed((): Settings["providerInstances"] => ({})),
      ),
    );
    // A secret reference is not a path.
    const variable = (instance: ProviderInstanceConfig, name: string) => {
      const value = instance.environment?.find((entry) => entry.name === name)?.value;
      return typeof value === "string" ? value : undefined;
    };
    const droid = new Set([home]);
    const prime = new Set([
      environment.PRIME_AGENT_CODING_AGENT_DIR ?? path.join(home, ".prime", "agent"),
    ]);
    for (const instance of instances) {
      if (instance.driver === "droid") {
        const value = variable(instance, "HOME");
        if (value) droid.add(value);
      }
      if (instance.driver === "prime-agent") {
        const value = variable(instance, "PRIME_AGENT_CODING_AGENT_DIR");
        if (value) prime.add(value);
      }
    }
    return { droid: [...droid], prime: [...prime] };
  });

  /* Prime's sessions run to hundreds of megabytes, so a file is parsed again only once it grows. */
  const sessions = new Map<string, { readonly size: bigint; readonly session: PrimeSession }>();

  const readPrimeSession = Effect.fn("ChildWork.readPrimeSession")(function* (file: string) {
    const info = yield* fs.stat(file).pipe(Effect.option);
    if (Option.isNone(info)) return null;
    const known = sessions.get(file);
    if (known?.size === info.value.size) return known.session;
    let startedAt: number | null = null;
    const replies: PrimeReply[] = [];
    yield* fs.stream(file).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.runForEach((line) =>
        Effect.sync(() => {
          const isHeader = startedAt === null && line.includes('"session"');
          if (!isHeader && !line.includes('"usage"')) return;
          const entry = Option.getOrUndefined(decodePrimeEntry(line));
          if (entry?.type === "session") startedAt = millis(entry.timestamp);
          const at = millis(entry?.timestamp);
          const message = entry?.message;
          if (at === null || message?.role !== "assistant" || !message.usage) return;
          const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0 } = message.usage;
          replies.push({
            at,
            model: message.model ?? null,
            usage: {
              input: input + cacheRead + cacheWrite,
              cachedInput: cacheRead,
              cacheCreation: cacheWrite,
              output,
            },
          });
        }),
      ),
      Effect.ignore,
    );
    const session = { startedAt, replies };
    sessions.set(file, { size: info.value.size, session });
    return session;
  });

  /* A thread can move between sessions, and a session's file is named for it. */
  const readPrimeThreads = sql<{
    readonly providerThreadId: string;
    readonly threadId: string;
    readonly session: string | null;
  }>`
    SELECT
      provider_thread_id AS "providerThreadId",
      thread_id AS "threadId",
      json_extract(payload_json, '$.nativeThreadRef.nativeId') AS "session"
    FROM orchestration_v2_projection_provider_threads
    WHERE COALESCE(driver, provider) = 'prime-agent' AND thread_id IS NOT NULL
  `.pipe(readOnly);

  const readSubagents = sql<{
    readonly threadId: string;
    readonly driver: ChildDriver;
    readonly nativeId: string | null;
    readonly endedAt: string | null;
    readonly parentModel: string | null;
    readonly model: string | null;
  }>`
    SELECT
      task.thread_id AS "threadId",
      task.driver AS "driver",
      json_extract(task.payload_json, '$.nativeTaskRef.nativeId') AS "nativeId",
      task.completed_at AS "endedAt",
      json_extract(run.payload_json, '$.modelSelection.model') AS "parentModel",
      json_extract(task.payload_json, '$.model') AS "model"
    FROM orchestration_v2_projection_subagents AS task
    LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = task.run_id
    WHERE task.origin = 'provider_native' AND task.driver IN ('droid', 'prime-agent')
  `.pipe(readOnly);

  const readDroidChildren = Effect.fn("ChildWork.readDroidChildren")(function* (
    rows: Effect.Success<typeof readSubagents>,
    droidHomes: ReadonlyArray<string>,
  ) {
    const found = new Map<string, ChildRun>();
    if (rows.length === 0) return found;
    const files = new Map<string, string>();
    for (const home of droidHomes) {
      for (const folder of ["sessions", "sessions-archive"]) {
        const root = path.join(home, ".factory", folder);
        for (const entry of yield* readDirectory(root)) {
          // Sessions sit in a folder per working directory, and some at the top.
          const nested = entry.endsWith(".settings.json")
            ? [entry]
            : (yield* readDirectory(path.join(root, entry))).map((name) => path.join(entry, name));
          for (const name of nested) {
            if (!name.endsWith(".settings.json")) continue;
            files.set(path.basename(name, ".settings.json"), path.join(root, name));
          }
        }
      }
    }
    for (const row of rows) {
      const endedAt = millis(row.endedAt);
      if (row.nativeId === null || endedAt === null) continue;
      const file = files.get(row.nativeId);
      const child = file
        ? Option.getOrUndefined(decodeDroidSettings(yield* readText(file)))
        : undefined;
      const tokens = child?.inclusiveTokenUsage;
      const cachedInput = tokens?.cacheReadTokens ?? 0;
      const cacheCreation = tokens?.cacheCreationTokens ?? 0;
      let model = realModel(child?.model ?? row.model);
      if (model === null && file) {
        const transcript = file.replace(/\.settings\.json$/u, ".jsonl");
        model = transcriptModel(yield* readText(transcript));
      }
      found.set(`droid:${row.nativeId}`, {
        threadId: row.threadId,
        driver: "droid",
        endedAt,
        parentModel: realModel(row.parentModel),
        model,
        usage: tokens
          ? {
              input: (tokens.inputTokens ?? 0) + cachedInput + cacheCreation,
              cachedInput,
              cacheCreation,
              output: tokens.outputTokens ?? 0,
            }
          : null,
      });
    }
    return found;
  });

  const readPrimeChildren = Effect.fn("ChildWork.readPrimeChildren")(function* (
    rows: Effect.Success<typeof readSubagents>,
    agentDirs: ReadonlyArray<string>,
  ) {
    const threads = yield* readPrimeThreads;
    // Keyed by the session's id, which also names the folder of its children's files.
    const parents = new Map(
      threads.flatMap((thread) =>
        thread.session ? [[path.basename(thread.session, ".jsonl"), thread] as const] : [],
      ),
    );
    // A recorded child's id is `rlm:<provider thread>:<child>`.
    const recorded = new Map(
      rows.flatMap((row) => {
        const split = row.nativeId?.lastIndexOf(":") ?? -1;
        return split < 0
          ? []
          : [[`${row.nativeId!.slice(4, split)}\n${row.nativeId!.slice(split + 1)}`, row] as const];
      }),
    );
    const createdAt = yield* sql<{ readonly threadId: string; readonly createdAt: string }>`
      SELECT thread_id AS "threadId", created_at AS "createdAt"
      FROM orchestration_v2_projection_threads
      WHERE default_provider = 'prime-agent' OR thread_id IN (
        SELECT thread_id FROM orchestration_v2_projection_subagents WHERE driver = 'prime-agent'
      )
    `.pipe(readOnly);

    const found = new Map<string, ChildRun>();
    const roots = new Set([
      ...agentDirs,
      ...threads.flatMap(({ session }) => (session ? [path.dirname(path.dirname(session))] : [])),
    ]);
    for (const root of roots) {
      for (const parentId of yield* readDirectory(path.join(root, "session-artifacts"))) {
        const known = parents.get(parentId);
        const parentFile = path.join(root, "sessions", `${parentId}.jsonl`);
        let parent: PrimeSession | null = null;
        let threadId = known?.threadId;
        if (threadId === undefined) {
          parent = yield* readPrimeSession(parentFile);
          const startedAt = parent?.startedAt;
          if (startedAt === null || startedAt === undefined) continue;
          const matches = createdAt.filter(
            (thread) => Math.abs((millis(thread.createdAt) ?? 0) - startedAt) < SAME_START_MS,
          );
          if (matches.length !== 1) continue;
          threadId = matches[0]!.threadId;
        }
        const artifacts = path.join(root, "session-artifacts", parentId);
        for (const childId of yield* readDirectory(artifacts)) {
          const directory = path.join(artifacts, childId);
          const file = (yield* readDirectory(directory)).find((name) => name.endsWith(".jsonl"));
          if (file === undefined) continue;
          const session = yield* readPrimeSession(path.join(directory, file));
          const last = session?.replies.at(-1);
          const endedAt = last?.at ?? session?.startedAt ?? null;
          if (session === null || endedAt === null) continue;
          const row = known ? recorded.get(`${known.providerThreadId}\n${childId}`) : undefined;
          let parentModel = row?.parentModel ?? null;
          if (parentModel === null) {
            parent ??= yield* readPrimeSession(parentFile);
            const spawnedAt = session.startedAt ?? endedAt;
            parentModel = parent?.replies.findLast((reply) => reply.at <= spawnedAt)?.model ?? null;
          }
          const meta = Option.getOrUndefined(
            decodeRlmSubagent(yield* readText(path.join(directory, "rlm-subagent.json"))),
          )?.model;
          found.set(`prime:${known?.providerThreadId ?? parentId}:${childId}`, {
            threadId,
            driver: "prime-agent",
            endedAt,
            parentModel,
            model: meta ? `${meta.provider}/${meta.modelId}` : (last?.model ?? row?.model ?? null),
            usage: totalUsage(session.replies),
          });
        }
      }
    }
    // Recorded children whose files are gone still have the model T3 saw.
    for (const [key, row] of recorded) {
      const id = `prime:${key.replace("\n", ":")}`;
      const endedAt = millis(row.endedAt);
      if (found.has(id) || endedAt === null) continue;
      const { threadId, parentModel, model } = row;
      found.set(id, { threadId, driver: "prime-agent", endedAt, parentModel, model, usage: null });
    }
    return found;
  });

  // One writer at a time: the reactor and a Wrapped read can overlap.
  const lock = yield* Semaphore.make(1);

  const children = Effect.fn("ChildWork.children")(
    function* () {
      const { droid, prime } = yield* homes();
      const rows = yield* readSubagents;
      const found = new Map([
        ...(yield* readDroidChildren(
          rows.filter((row) => row.driver === "droid"),
          droid,
        )),
        ...(yield* readPrimeChildren(
          rows.filter((row) => row.driver === "prime-agent"),
          prime,
        )),
      ]);
      const text = yield* readText(ledgerPath);
      const ledger = new Map(
        Object.entries(Option.getOrElse(decodeLedger(text), () => ({}))),
      ) as Map<string, ChildRun>;
      for (const [key, child] of found) {
        const known = ledger.get(key);
        // What the files no longer say is kept from when they did.
        ledger.set(key, {
          ...child,
          parentModel: child.parentModel ?? known?.parentModel ?? null,
          model: child.model ?? known?.model ?? null,
          usage: child.usage ?? known?.usage ?? null,
        });
      }
      const next = yield* encodeLedger(Object.fromEntries(ledger));
      if (ledger.size > 0 && next !== text) {
        yield* writeFileStringAtomically({ filePath: ledgerPath, contents: next }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
      }
      const from = millis(WRAPPED_FROM)!;
      const until = millis(WRAPPED_UNTIL)!;
      return [...ledger.values()].filter((child) => child.endedAt >= from && child.endedAt < until);
    },
    lock.withPermit,
    Effect.catchCause((cause) =>
      Effect.logWarning("reading child work failed", { cause }).pipe(Effect.as([])),
    ),
  );

  const turnUsage = Effect.fn("ChildWork.turnUsage")(
    function* () {
      const rows = yield* sql<{
        readonly id: string;
        readonly providerThreadId: string;
        readonly startedAt: string | null;
        readonly endedAt: string | null;
        readonly missing: number;
      }>`
        SELECT
          provider_turn_id AS "id",
          provider_thread_id AS "providerThreadId",
          started_at AS "startedAt",
          completed_at AS "endedAt",
          json_extract(payload_json, '$.turnTokenUsage.inputTokens') IS NULL
            AND completed_at >= ${WRAPPED_FROM}
            AND completed_at < ${WRAPPED_UNTIL} AS "missing"
        FROM orchestration_v2_projection_provider_turns
        WHERE provider_thread_id IN (
          SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
          WHERE COALESCE(driver, provider) = 'prime-agent'
        )
      `.pipe(readOnly);
      const found = new Map<string, TokenCounts>();
      const wanted = new Set(rows.flatMap((row) => (row.missing ? [row.id] : [])));
      if (wanted.size === 0) return found;
      const turns = Map.groupBy(rows, (row) => row.providerThreadId);
      for (const thread of yield* readPrimeThreads) {
        const own = turns.get(thread.providerThreadId);
        if (!thread.session || !own?.some((turn) => wanted.has(turn.id))) continue;
        const session = yield* readPrimeSession(thread.session);
        if (session === null) continue;
        const times = own.flatMap((turn): Turn[] => {
          const from = millis(turn.startedAt);
          const to = millis(turn.endedAt);
          return from === null || to === null ? [] : [{ id: turn.id, from, to }];
        });
        for (const [id, usage] of usageOfTurns(session.replies, times, wanted)) {
          found.set(id, usage);
        }
      }
      return found;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("reading Prime turn usage failed", { cause }).pipe(
        Effect.as(new Map<string, TokenCounts>()),
      ),
    ),
  );

  const finishedChild = (event: OrchestrationV2DomainEvent) =>
    event.type === "subagent.updated" &&
    event.payload.origin === "provider_native" &&
    (event.payload.driver === "droid" || event.payload.driver === "prime-agent") &&
    event.payload.completedAt !== null;

  const start: ChildWork["Service"]["start"] = Effect.fn("ChildWork.start")(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* forkParked(
      orchestrator.streamDomainEvents.pipe(
        Stream.filter(finishedChild),
        Stream.runForEach(() => children()),
        Effect.catchCause((cause) => Effect.logWarning("child work stream failed", { cause })),
      ),
    );
  });

  return ChildWork.of({ children, turnUsage, start });
});

export const layer = Layer.effect(ChildWork, make);
