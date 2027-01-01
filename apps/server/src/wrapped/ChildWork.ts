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
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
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

/*
 * Kept so a child stays counted after its session files are gone. Entries are decoded one at a
 * time, so one a newer version wrote is carried through rather than lost.
 */
const Ledger = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeLedger = Schema.decodeUnknownOption(Ledger);
const encodeLedger = Schema.encodeEffect(Ledger);
const decodeChildRun = Schema.decodeUnknownOption(ChildRun);

/** Whether everything one read asked for could be read. A file that is not there is no failure. */
interface Pass {
  complete: boolean;
}

const fail = (pass: Pass, cause: unknown) =>
  Effect.suspend(() => {
    pass.complete = false;
    return Effect.logWarning("reading child work failed", { cause });
  });

/** Runs one part of a read. What it cannot read is left out, and the pass says so. */
const attempt = <A, E, R, B>(pass: Pass, fallback: B, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.catchCause((cause) => fail(pass, cause).pipe(Effect.as<A | B>(fallback))));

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

interface SubagentRow {
  readonly threadId: string;
  readonly driver: ChildDriver;
  readonly nativeId: string | null;
  readonly endedAt: string | null;
  readonly parentModel: string | null;
  readonly model: string | null;
}

type SubagentEvent = Extract<OrchestrationV2DomainEvent, { type: "subagent.updated" }>;

/** A recorded Prime child's id is `rlm:<provider thread>:<child>`. */
const primeRef = (nativeId: string) => {
  const split = nativeId.lastIndexOf(":");
  return split < 0
    ? null
    : { providerThreadId: nativeId.slice(4, split), childId: nativeId.slice(split + 1) };
};

/*
 * A child's id is random, while the session it sits under changes when its thread moves to another,
 * so only the child's id may key it.
 */
const primeKey = (childId: string) => `prime:${childId}`;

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
    readonly children: () => Effect.Effect<{
      readonly children: ReadonlyArray<ChildRun>;
      /** False when some of it could not be read or kept, so a later read may say more. */
      readonly complete: boolean;
    }>;
    /** Usage by provider turn id, for Prime turns that stored no token counts. */
    readonly turnUsage: () => Effect.Effect<{
      readonly usage: ReadonlyMap<string, TokenCounts>;
      readonly complete: boolean;
    }>;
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

  const orMissing =
    <B>(pass: Pass, fallback: B, missing: ReadonlyArray<string> = ["NotFound"]) =>
    <A, R>(effect: Effect.Effect<A, PlatformError.PlatformError, R>) =>
      effect.pipe(
        Effect.catch((error) =>
          (missing.includes(error.reason._tag) ? Effect.void : fail(pass, error)).pipe(
            Effect.as<A | B>(fallback),
          ),
        ),
      );
  // `BadResource` is a file asked for its entries.
  const readDirectory = (pass: Pass, directory: string) =>
    fs.readDirectory(directory).pipe(orMissing(pass, [], ["NotFound", "BadResource"]));
  const readText = (pass: Pass, file: string) => fs.readFileString(file).pipe(orMissing(pass, ""));

  /** Where each configured account of `driver` keeps its sessions. */
  const homes = Effect.fn("ChildWork.homes")(function* (pass: Pass) {
    const environment = yield* HostProcess.Environment;
    const home = yield* HostProcess.HomeDirectory;
    const instances: ReadonlyArray<ProviderInstanceConfig> = Object.values(
      yield* attempt(
        pass,
        {} as Settings["providerInstances"],
        settings.getSettings.pipe(Effect.map((value) => value.providerInstances)),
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

  /** `null` when there is no file, or not all of it could be read: a part would undercount. */
  const readPrimeSession = Effect.fn("ChildWork.readPrimeSession")(function* (
    pass: Pass,
    file: string,
  ) {
    const info = yield* fs.stat(file).pipe(Effect.asSome, orMissing(pass, Option.none()));
    if (Option.isNone(info)) return null;
    const known = sessions.get(file);
    if (known?.size === info.value.size) return known.session;
    let startedAt: number | null = null;
    const replies: PrimeReply[] = [];
    const read = yield* fs.stream(file).pipe(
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
      Effect.as(true),
      orMissing(pass, false),
    );
    if (!read) return null;
    const session = { startedAt, replies };
    sessions.set(file, { size: info.value.size, session });
    return session;
  });

  /** When a session began, from its first line alone. */
  const readPrimeStart = (pass: Pass, file: string) =>
    fs.stream(file).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.runHead,
      Effect.map((line) => {
        const entry = Option.getOrUndefined(Option.flatMap(line, decodePrimeEntry));
        return entry?.type === "session" ? millis(entry.timestamp) : null;
      }),
      orMissing(pass, null),
    );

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

  const readSubagents = sql<SubagentRow>`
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

  const droidRoots = (droidHomes: ReadonlyArray<string>) =>
    droidHomes.flatMap((home) =>
      ["sessions", "sessions-archive"].map((folder) => path.join(home, ".factory", folder)),
    );

  /** Every Droid session's settings file by session id, for a read of the whole year. */
  const listDroidSettings = Effect.fn("ChildWork.listDroidSettings")(function* (
    pass: Pass,
    droidHomes: ReadonlyArray<string>,
  ) {
    const files = new Map<string, string>();
    for (const root of droidRoots(droidHomes)) {
      for (const entry of yield* readDirectory(pass, root)) {
        // Sessions sit in a folder per working directory, and some at the top.
        const nested = entry.endsWith(".settings.json")
          ? [entry]
          : (yield* readDirectory(pass, path.join(root, entry))).map((name) =>
              path.join(entry, name),
            );
        for (const name of nested) {
          if (!name.endsWith(".settings.json")) continue;
          files.set(path.basename(name, ".settings.json"), path.join(root, name));
        }
      }
    }
    return files;
  });

  /** One session's settings file, without listing what else each folder holds. */
  const findDroidSettings = Effect.fn("ChildWork.findDroidSettings")(function* (
    pass: Pass,
    droidHomes: ReadonlyArray<string>,
    sessionId: string,
  ) {
    const fileName = `${sessionId}.settings.json`;
    for (const root of droidRoots(droidHomes)) {
      for (const folder of ["", ...(yield* readDirectory(pass, root))]) {
        const file = path.join(root, folder, fileName);
        if (yield* fs.exists(file).pipe(orMissing(pass, false, ["NotFound", "BadResource"]))) {
          return file;
        }
      }
    }
    return undefined;
  });

  const readDroidChild = Effect.fn("ChildWork.readDroidChild")(function* (
    pass: Pass,
    row: SubagentRow,
    file: string | undefined,
  ) {
    const found = new Map<string, ChildRun>();
    const endedAt = millis(row.endedAt);
    if (row.nativeId === null || endedAt === null) return found;
    const child = file
      ? Option.getOrUndefined(decodeDroidSettings(yield* readText(pass, file)))
      : undefined;
    const tokens = child?.inclusiveTokenUsage;
    const cachedInput = tokens?.cacheReadTokens ?? 0;
    const cacheCreation = tokens?.cacheCreationTokens ?? 0;
    let model = realModel(child?.model ?? row.model);
    if (model === null && file) {
      const transcript = file.replace(/\.settings\.json$/u, ".jsonl");
      model = transcriptModel(yield* readText(pass, transcript));
    }
    return found.set(`droid:${row.nativeId}`, {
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
  });

  const readDroidChildren = Effect.fn("ChildWork.readDroidChildren")(function* (
    pass: Pass,
    rows: ReadonlyArray<SubagentRow>,
    droidHomes: ReadonlyArray<string>,
  ) {
    const found = new Map<string, ChildRun>();
    if (rows.length === 0) return found;
    const files = yield* listDroidSettings(pass, droidHomes);
    for (const row of rows) {
      const file = row.nativeId === null ? undefined : files.get(row.nativeId);
      for (const [key, child] of yield* readDroidChild(pass, row, file)) found.set(key, child);
    }
    return found;
  });

  /** What one Prime child's folder says of it, or `null` when it holds no session. */
  const readPrimeChildFolder = Effect.fn("ChildWork.readPrimeChildFolder")(function* (
    pass: Pass,
    directory: string,
  ) {
    const file = (yield* readDirectory(pass, directory)).find((name) => name.endsWith(".jsonl"));
    if (file === undefined) return null;
    const session = yield* readPrimeSession(pass, path.join(directory, file));
    const last = session?.replies.at(-1);
    const endedAt = last?.at ?? session?.startedAt ?? null;
    if (session === null || endedAt === null) return null;
    const meta = Option.getOrUndefined(
      decodeRlmSubagent(yield* readText(pass, path.join(directory, "rlm-subagent.json"))),
    )?.model;
    return {
      startedAt: session.startedAt,
      endedAt,
      model: meta ? `${meta.provider}/${meta.modelId}` : (last?.model ?? null),
      usage: totalUsage(session.replies),
    };
  });

  const readPrimeChildren = Effect.fn("ChildWork.readPrimeChildren")(function* (
    pass: Pass,
    rows: ReadonlyArray<SubagentRow>,
    agentDirs: ReadonlyArray<string>,
  ) {
    const threads = yield* readPrimeThreads;
    // Keyed by the session's id, which also names the folder of its children's files.
    const parents = new Map(
      threads.flatMap((thread) =>
        thread.session ? [[path.basename(thread.session, ".jsonl"), thread] as const] : [],
      ),
    );
    const recorded = new Map(
      rows.flatMap((row) => {
        const ref = row.nativeId === null ? null : primeRef(row.nativeId);
        return ref === null ? [] : [[ref.childId, row] as const];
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
      for (const parentId of yield* readDirectory(pass, path.join(root, "session-artifacts"))) {
        const parentFile = path.join(root, "sessions", `${parentId}.jsonl`);
        let parent: PrimeSession | null = null;
        let threadId = parents.get(parentId)?.threadId;
        if (threadId === undefined) {
          const startedAt = yield* readPrimeStart(pass, parentFile);
          if (startedAt === null) continue;
          const matches = createdAt.filter(
            (thread) => Math.abs((millis(thread.createdAt) ?? 0) - startedAt) < SAME_START_MS,
          );
          if (matches.length !== 1) continue;
          threadId = matches[0]!.threadId;
        }
        const artifacts = path.join(root, "session-artifacts", parentId);
        for (const childId of yield* readDirectory(pass, artifacts)) {
          const child = yield* readPrimeChildFolder(pass, path.join(artifacts, childId));
          if (child === null) continue;
          const key = primeKey(childId);
          // A moved thread can leave a copy of a child behind; the one that ran longer is whole.
          if ((found.get(key)?.endedAt ?? 0) > child.endedAt) continue;
          const row = recorded.get(childId);
          let parentModel = row?.parentModel ?? null;
          if (parentModel === null) {
            parent ??= yield* readPrimeSession(pass, parentFile);
            const spawnedAt = child.startedAt ?? child.endedAt;
            parentModel = parent?.replies.findLast((reply) => reply.at <= spawnedAt)?.model ?? null;
          }
          found.set(key, {
            threadId,
            driver: "prime-agent",
            endedAt: child.endedAt,
            parentModel,
            model: child.model ?? row?.model ?? null,
            usage: child.usage,
          });
        }
      }
    }
    // Recorded children whose files are gone still have the model T3 saw.
    for (const [childId, row] of recorded) {
      const endedAt = millis(row.endedAt);
      if (found.has(primeKey(childId)) || endedAt === null) continue;
      const { threadId, parentModel, model } = row;
      found.set(primeKey(childId), {
        threadId,
        driver: "prime-agent",
        endedAt,
        parentModel,
        model,
        usage: null,
      });
    }
    return found;
  });

  /** Writes what was found into the ledger, and returns everything now known. */
  const keep = Effect.fn("ChildWork.keep")(function* (
    pass: Pass,
    found: ReadonlyMap<string, ChildRun>,
  ) {
    const text = yield* fs.readFileString(ledgerPath).pipe(
      Effect.asSome,
      Effect.catch((error) =>
        error.reason._tag === "NotFound"
          ? Effect.succeedSome("")
          : fail(pass, error).pipe(Effect.as(Option.none<string>())),
      ),
    );
    let writable = Option.isSome(text);
    let entries: Readonly<Record<string, unknown>> = {};
    if (Option.isSome(text) && text.value !== "") {
      const decoded = decodeLedger(text.value);
      if (Option.isSome(decoded)) {
        entries = decoded.value;
      } else {
        // Set aside, never overwritten: it may hold children whose files are gone.
        const aside = `${ledgerPath}.unreadable-${yield* Clock.currentTimeMillis}`;
        writable = yield* attempt(pass, false, fs.rename(ledgerPath, aside).pipe(Effect.as(true)));
        yield* fail(pass, `${ledgerPath} is not a ledger`);
      }
    }
    const next = new Map(Object.entries(entries));
    const known = new Map<string, ChildRun>();
    for (const [key, entry] of next) {
      const child = decodeChildRun(entry);
      if (Option.isSome(child)) known.set(key, child.value);
    }
    for (const [key, child] of found) {
      const before = known.get(key);
      // What the files no longer say is kept from when they did.
      const merged = {
        ...child,
        parentModel: child.parentModel ?? before?.parentModel ?? null,
        model: child.model ?? before?.model ?? null,
        usage: child.usage ?? before?.usage ?? null,
      };
      known.set(key, merged);
      // An entry this version cannot read stays as it is.
      if (before === undefined && next.has(key)) continue;
      next.set(key, Object.assign({}, next.get(key), merged));
    }
    if (writable && next.size > 0) {
      yield* attempt(
        pass,
        undefined,
        Effect.gen(function* () {
          const contents = yield* encodeLedger(Object.fromEntries(next));
          if (contents === Option.getOrUndefined(text)) return;
          yield* writeFileStringAtomically({ filePath: ledgerPath, contents }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          );
        }),
      );
    }
    return known;
  });

  // One writer at a time: the reactor and a Wrapped read can overlap.
  const lock = yield* Semaphore.make(1);

  const children = Effect.fn("ChildWork.children")(function* () {
    const pass: Pass = { complete: true };
    const { droid, prime } = yield* homes(pass);
    const rows = yield* attempt(pass, [], readSubagents);
    const none = new Map<string, ChildRun>();
    const droidRows = rows.filter((row) => row.driver === "droid");
    const primeRows = rows.filter((row) => row.driver === "prime-agent");
    const found = new Map([
      ...(yield* attempt(pass, none, readDroidChildren(pass, droidRows, droid))),
      ...(yield* attempt(pass, none, readPrimeChildren(pass, primeRows, prime))),
    ]);
    const known = yield* keep(pass, found);
    const from = millis(WRAPPED_FROM)!;
    const until = millis(WRAPPED_UNTIL)!;
    return {
      children: [...known.values()].filter(
        (child) => child.endedAt >= from && child.endedAt < until,
      ),
      complete: pass.complete,
    };
  }, lock.withPermit);

  const turnUsage = Effect.fn("ChildWork.turnUsage")(function* () {
    const pass: Pass = { complete: true };
    const found = new Map<string, TokenCounts>();
    yield* attempt(
      pass,
      undefined,
      Effect.gen(function* () {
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
        const wanted = new Set(rows.flatMap((row) => (row.missing ? [row.id] : [])));
        if (wanted.size === 0) return;
        const turns = Map.groupBy(rows, (row) => row.providerThreadId);
        for (const thread of yield* readPrimeThreads) {
          const own = turns.get(thread.providerThreadId);
          if (!thread.session || !own?.some((turn) => wanted.has(turn.id))) continue;
          const session = yield* readPrimeSession(pass, thread.session);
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
      }),
    );
    return { usage: found, complete: pass.complete };
  });

  /** Reads and keeps the one child that finished. A whole-year read covers what this misses. */
  const recordFinished = Effect.fn("ChildWork.recordFinished")(function* ({
    payload: task,
  }: SubagentEvent) {
    const nativeId = task.nativeTaskRef?.nativeId ?? null;
    if (nativeId === null || task.completedAt === null) return;
    const pass: Pass = { complete: true };
    const { droid } = yield* homes(pass);
    const runs =
      task.runId === null
        ? []
        : yield* sql<{ readonly model: string | null }>`
            SELECT json_extract(payload_json, '$.modelSelection.model') AS "model"
            FROM orchestration_v2_projection_runs
            WHERE run_id = ${task.runId}
          `.pipe(readOnly);
    const parentModel = runs[0]?.model ?? null;
    const endedAt = DateTime.formatIso(task.completedAt);

    if (task.driver === "droid") {
      const row: SubagentRow = {
        threadId: task.threadId,
        driver: "droid",
        nativeId,
        endedAt,
        parentModel,
        model: task.model,
      };
      const file = yield* findDroidSettings(pass, droid, nativeId);
      yield* keep(pass, yield* readDroidChild(pass, row, file));
      return;
    }

    const ref = primeRef(nativeId);
    if (ref === null) return;
    const threads = yield* sql<{ readonly session: string | null }>`
      SELECT json_extract(payload_json, '$.nativeThreadRef.nativeId') AS "session"
      FROM orchestration_v2_projection_provider_threads
      WHERE provider_thread_id = ${ref.providerThreadId}
    `.pipe(readOnly);
    const session = threads[0]?.session;
    if (!session) return;
    const root = path.dirname(path.dirname(session));
    const parentId = path.basename(session, ".jsonl");
    const child = yield* readPrimeChildFolder(
      pass,
      path.join(root, "session-artifacts", parentId, ref.childId),
    );
    if (child === null) return;
    yield* keep(
      pass,
      new Map([
        [
          primeKey(ref.childId),
          {
            threadId: task.threadId,
            driver: "prime-agent",
            endedAt: child.endedAt,
            // Left to a whole-year read when no run says: the parent's session is too big for now.
            parentModel,
            model: child.model ?? task.model,
            usage: child.usage,
          },
        ],
      ]),
    );
  }, lock.withPermit);

  const finishedChild = (event: OrchestrationV2DomainEvent): event is SubagentEvent =>
    event.type === "subagent.updated" &&
    event.payload.origin === "provider_native" &&
    (event.payload.driver === "droid" || event.payload.driver === "prime-agent") &&
    event.payload.completedAt !== null;

  const start: ChildWork["Service"]["start"] = Effect.fn("ChildWork.start")(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* forkParked(
      orchestrator.streamReactorEvents("lifecycle").pipe(
        Stream.filter(finishedChild),
        Stream.runForEach((event) =>
          recordFinished(event).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("recording child work failed", { cause }),
            ),
          ),
        ),
        Effect.catchCause((cause) => Effect.logWarning("child work stream failed", { cause })),
      ),
    );
  });

  return ChildWork.of({ children, turnUsage, start });
});

export const layer = Layer.effect(ChildWork, make);
