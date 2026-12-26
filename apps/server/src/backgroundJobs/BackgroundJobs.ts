import {
  BACKGROUND_JOBS_PER_THREAD,
  BackgroundJobError,
  BackgroundJobId,
  type BackgroundJob,
  type ThreadBackgroundJob,
} from "@t3tools/contracts/backgroundJobs";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { redactProviderFailureText } from "@t3tools/provider-core/server/failure";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import { terminalOutputPlainText } from "@t3tools/shared/terminalOutput";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";
import { shouldExcludeTerminalEnvKey } from "../terminal/Manager.ts";
import * as JobProcess from "./jobProcess.ts";

const LOG_ROTATE_BYTES = 16 * 1024 * 1024;
const STOP_GRACE = Duration.seconds(10);
const KILL_WAIT = Duration.seconds(5);
const KEEP_ENDED = Duration.days(7);
const KEEP_ENDED_PER_THREAD = 20;
const TAIL_BYTES = 128 * 1024;
const WAKE_TAIL_LINES = 20;
const WAKE_TAIL_CHARS = 4_000;
const READ_TAIL_CHARS = 30_000;
const LISTED_COMMAND_CHARS = 2_000;
const RESTART_CONTINUATION_WAIT = "2 minutes";

const JobRecord = Schema.Struct({
  version: Schema.Literal(1),
  id: BackgroundJobId,
  threadId: ThreadId,
  environmentId: EnvironmentId,
  title: TrimmedNonEmptyString,
  command: Schema.String,
  cwd: Schema.String,
  startedAt: Schema.DateTimeUtcFromString,
  /** Absent while the process is being started. */
  process: Schema.optional(
    Schema.Struct({
      pid: Schema.Int.check(Schema.isGreaterThan(1)),
      startTime: Schema.NullOr(Schema.String),
    }),
  ),
  /** `thread` is the thread's own Stop, its archiving or its deletion. */
  stoppedBy: Schema.optional(Schema.Literals(["agent", "user", "thread"])),
  end: Schema.optional(
    Schema.Struct({
      status: Schema.Literals(["exited", "stopped", "lost"]),
      exitCode: Schema.NullOr(Schema.Int),
      at: Schema.DateTimeUtcFromString,
    }),
  ),
  /** The thread was told about the end, or nobody has to be. */
  wakeSettled: Schema.optional(Schema.Literal(true)),
});
type JobRecord = typeof JobRecord.Type;
const JobRecordJson = Schema.fromJsonString(JobRecord);
const encodeRecord = Schema.encodeEffect(JobRecordJson);
const decodeRecord = Schema.decodeUnknownEffect(JobRecordJson);

interface Entry {
  record: JobRecord;
  supervised: boolean;
  readonly ended: Deferred.Deferred<void>;
}

type StoppedBy = NonNullable<JobRecord["stoppedBy"]>;

/**
 * Commands that T3 runs for a thread outside any provider session. Each is a process in its own
 * session with a folder under the state directory, so a restarted server finds it again and tells
 * the thread when it ends.
 */
export class BackgroundJobs extends Context.Service<
  BackgroundJobs,
  {
    readonly start: (input: {
      readonly threadId: ThreadId;
      readonly title: string;
      readonly command: string;
      readonly cwd: string;
    }) => Effect.Effect<BackgroundJob, BackgroundJobError>;
    /** Newest first. Without a thread, every thread's jobs. */
    readonly list: (threadId?: ThreadId) => Effect.Effect<ReadonlyArray<BackgroundJob>>;
    readonly read: (input: {
      readonly jobId: BackgroundJobId;
      readonly lines: number;
    }) => Effect.Effect<
      { readonly job: BackgroundJob; readonly output: string },
      BackgroundJobError
    >;
    /** Returns once the job has ended. */
    readonly stop: (input: {
      readonly threadId: ThreadId;
      readonly jobId: BackgroundJobId;
      readonly by: "agent" | "user";
    }) => Effect.Effect<BackgroundJob, BackgroundJobError>;
    /** Returns once every running job is asked to stop. The thread is not woken for them. */
    readonly stopThread: (threadId: ThreadId) => Effect.Effect<void>;
    /** Takes up the jobs a previous server left. Runs once, after orchestration has recovered. */
    readonly adopt: Effect.Effect<void>;
  }
>()("t3/backgroundJobs/BackgroundJobs") {}

/** The last `lines` lines without escapes or credentials, cut to `maxChars` from the end. */
function jobOutputTail(text: string, lines: number, maxChars: number): string {
  const tail = redactProviderFailureText(terminalOutputPlainText(text))
    .split("\n")
    .slice(-lines)
    .join("\n");
  return tail.length <= maxChars ? tail : `…${tail.slice(-maxChars)}`;
}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const serverEnvironment = yield* HostProcess.Environment;
  const agentScope = yield* AgentScope;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const scope = yield* Effect.scope;
  const directory = path.join(stateDir, "jobs");
  const starting = yield* Semaphore.make(1);
  const jobs = new Map<BackgroundJobId, Entry>();

  const fileOf = (id: BackgroundJobId, name: string) => path.join(directory, id, name);
  const pipeOf = (id: BackgroundJobId) => fileOf(id, JobProcess.PIPE_FILE);
  const runningJobs = (threadId: ThreadId) =>
    [...jobs.values()].filter(
      ({ record }) => record.threadId === threadId && record.end === undefined,
    );

  const view = (record: JobRecord): BackgroundJob => ({
    jobId: record.id,
    threadId: record.threadId,
    environmentId: record.environmentId,
    title: record.title,
    command: record.command,
    cwd: record.cwd,
    status: record.end?.status ?? "running",
    exitCode: record.end?.exitCode ?? null,
    startedAt: DateTime.formatIso(record.startedAt),
    endedAt: record.end === undefined ? null : DateTime.formatIso(record.end.at),
    logPath: fileOf(record.id, JobProcess.LOG_FILE),
  });

  const update = Effect.fnUntraced(function* (entry: Entry, change: Partial<JobRecord>) {
    entry.record = { ...entry.record, ...change };
    yield* writeFileStringAtomically({
      filePath: fileOf(entry.record.id, "job.json"),
      contents: yield* encodeRecord(entry.record),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  });

  /** Null when the process is gone or the host does not say. */
  const processStartTime = Effect.fnUntraced(
    function* (pid: number) {
      if (platform === "linux") {
        const stat = yield* fs.readFileString(`/proc/${pid}/stat`);
        return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
      }
      const output = yield* spawner
        .string(
          ChildProcess.make("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
            env: { LC_ALL: "C", TZ: "UTC" },
            extendEnv: true,
            stdin: "ignore",
            stderr: "ignore",
          }),
        )
        .pipe(Effect.timeout("5 seconds"));
      return output.trim() || null;
    },
    Effect.orElseSucceed(() => null),
  );

  /** Shows the thread its running jobs. A deleted thread has nobody to show them to. */
  const syncThread = Effect.fn("BackgroundJobs.syncThread")(
    function* (threadId: ThreadId) {
      yield* threads.dispatch({
        type: "thread.background-jobs.sync",
        commandId: CommandId.make(`server:background-jobs:${threadId}:${yield* randomUuidV4}`),
        threadId,
        jobs: runningJobs(threadId).map(({ record }): ThreadBackgroundJob => ({
          id: record.id,
          title: record.title,
          command: record.command.slice(0, LISTED_COMMAND_CHARS),
          startedAt: DateTime.formatIso(record.startedAt),
        })),
      });
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not list a thread's background jobs", { threadId, cause }),
        ),
      ),
  );

  const readTail = Effect.fn("BackgroundJobs.readTail")(function* (id: BackgroundJobId) {
    const tailOf = Effect.fnUntraced(function* (name: string, bytes: number) {
      const file = fileOf(id, name);
      if (bytes <= 0 || !(yield* fs.exists(file))) return { text: "", size: 0 };
      const size = Number((yield* fs.stat(file)).size);
      const text = yield* fs
        .stream(file, { offset: Math.max(0, size - bytes) })
        .pipe(Stream.decodeText(), Stream.mkString);
      // A cut-off first line may hold half a credential that no pattern would recognise.
      return { text: size > bytes ? text.slice(text.indexOf("\n") + 1) : text, size };
    });
    const current = yield* tailOf(JobProcess.LOG_FILE, TAIL_BYTES);
    const older = yield* tailOf(JobProcess.OLD_LOG_FILE, TAIL_BYTES - current.size);
    return older.text + current.text;
  });

  const wakeMessage = Effect.fnUntraced(function* (record: JobRecord) {
    const { end } = record;
    if (end === undefined) return undefined;
    const outcome =
      end.status === "stopped"
        ? ("cancelled" as const)
        : end.status === "lost"
          ? ("unknown" as const)
          : end.exitCode === 0
            ? ("completed" as const)
            : ("failed" as const);
    const verb =
      end.status === "stopped"
        ? `was stopped by the user${end.exitCode === null ? "" : ` (exit code ${end.exitCode})`}`
        : end.status === "lost"
          ? "is gone and left no exit code. It was killed, or the machine restarted"
          : `ended with exit code ${end.exitCode}`;
    const ranFor = formatDuration(
      Math.max(0, DateTime.toEpochMillis(end.at) - DateTime.toEpochMillis(record.startedAt)),
    );
    const tail = jobOutputTail(
      yield* readTail(record.id).pipe(Effect.orElseSucceed(() => "")),
      WAKE_TAIL_LINES,
      WAKE_TAIL_CHARS,
    );
    const summary = `Background job "${record.title}" ${verb}`;
    const text = [
      `${summary}${end.status === "lost" ? "" : ` after ${ranFor}`}. Job id: ${record.id}.`,
      `Log: ${fileOf(record.id, JobProcess.LOG_FILE)}`,
      tail === "" ? "It printed nothing." : `Last lines:\n${tail}`,
    ].join("\n");
    return { outcome, summary, text };
  });

  /** Tells the thread once. The fixed command id makes a repeat after a crash the same message. */
  const wake = Effect.fn("BackgroundJobs.wake")(
    function* (entry: Entry) {
      const { record } = entry;
      if (record.wakeSettled === true) return;
      const { threadId } = record;
      const thread =
        record.stoppedBy === "agent" || record.stoppedBy === "thread"
          ? null
          : yield* threads.getThreadShell(threadId);
      const message = yield* wakeMessage(record);
      if (
        message !== undefined &&
        thread !== null &&
        thread.archivedAt === null &&
        thread.deletedAt === null &&
        thread.handoff?.state !== "departed"
      ) {
        // A message that runs first makes a pending restart continuation skip itself.
        const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
        const latest = latestExecutedRun(runs);
        if (latest !== null) {
          yield* orchestrator
            .awaitRestartContinuation(latest)
            .pipe(Effect.timeoutOption(RESTART_CONTINUATION_WAIT));
        }
        yield* threads
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:background-job:${record.id}:ended`),
            threadId,
            messageId: MessageId.make(`message:background-job:${record.id}:ended`),
            text: message.text,
            notification: {
              source: { kind: "command" },
              outcome: message.outcome,
              summary: message.summary,
              detail: message.text,
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          })
          .pipe(
            Effect.catchTags({
              OrchestratorCommandPreviouslyRejectedError: (error) =>
                Effect.logWarning("A thread refused its background job's wake", {
                  threadId,
                  jobId: record.id,
                  error,
                }),
            }),
          );
      }
      yield* update(entry, { wakeSettled: true });
    },
    Effect.retry({ schedule: Schedule.exponential("1 second"), times: 3 }),
    (effect, entry) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Keeping a background job's wake for the next start", {
            jobId: entry.record.id,
            cause,
          }),
        ),
      ),
  );

  const prune = Effect.fn("BackgroundJobs.prune")(
    function* () {
      const cutoff = DateTime.subtractDuration(yield* DateTime.now, KEEP_ENDED);
      const seen = new Map<ThreadId, number>();
      const ended = [...jobs.values()]
        .flatMap(({ record }) => (record.end === undefined ? [] : [{ record, end: record.end }]))
        .filter(({ record }) => record.wakeSettled === true)
        .toSorted((left, right) => DateTime.Order(right.end.at, left.end.at));
      for (const { record, end } of ended) {
        const newer = seen.get(record.threadId) ?? 0;
        seen.set(record.threadId, newer + 1);
        if (newer < KEEP_ENDED_PER_THREAD && DateTime.isGreaterThan(end.at, cutoff)) continue;
        jobs.delete(record.id);
        yield* fs.remove(path.join(directory, record.id), { recursive: true, force: true });
      }
    },
    Effect.ignoreCause({ log: true }),
  );

  const finish = Effect.fn("BackgroundJobs.finish")(function* (entry: Entry) {
    const { id, threadId, stoppedBy } = entry.record;
    const exitFile = fileOf(id, JobProcess.EXIT_FILE);
    const exit = yield* Effect.all([fs.readFileString(exitFile), fs.stat(exitFile)]).pipe(
      Effect.option,
    );
    const code = Option.isNone(exit) ? Number.NaN : Number.parseInt(exit.value[0], 10);
    // A job that ended while no server ran ended when it wrote the file, not now.
    const writtenAt = Option.flatMap(exit, ([, info]) => info.mtime);
    yield* update(entry, {
      end: {
        status:
          stoppedBy !== undefined ? "stopped" : Number.isNaN(code) ? "lost" : ("exited" as const),
        exitCode: Number.isNaN(code) ? null : code,
        at: Option.isSome(writtenAt)
          ? DateTime.fromDateUnsafe(writtenAt.value)
          : yield* DateTime.now,
      },
    });
    yield* Deferred.succeed(entry.ended, undefined);
    yield* syncThread(threadId);
    yield* wake(entry);
    yield* prune();
  });

  const awaitEnd = Effect.fn("BackgroundJobs.awaitEnd")(
    function* (id: BackgroundJobId) {
      // The waiting shell can be killed on its own, so its end alone proves nothing.
      while (yield* JobProcess.isAlive(pipeOf(id))) yield* JobProcess.pipeClosed(pipeOf(id));
    },
    Effect.retry({ schedule: Schedule.exponential("1 second"), times: 10 }),
  );

  const supervise = (entry: Entry) => {
    entry.supervised = true;
    return awaitEnd(entry.record.id).pipe(
      Effect.andThen(finish(entry)),
      Effect.catch((cause) =>
        Effect.logError("Lost track of a background job until the next start", {
          jobId: entry.record.id,
          cause,
        }),
      ),
      Effect.forkIn(scope),
    );
  };

  const signal = Effect.fn("BackgroundJobs.signal")(
    function* (entry: Entry, name: NodeJS.Signals) {
      const { id, process: recorded } = entry.record;
      if (recorded === undefined || !(yield* JobProcess.isAlive(pipeOf(id)))) return;
      const startTime = yield* processStartTime(recorded.pid);
      if (recorded.startTime !== null && startTime !== null && startTime !== recorded.startTime) {
        yield* Effect.logWarning("Not signalling a background job whose pid was reused", {
          jobId: id,
          pid: recorded.pid,
        });
        return;
      }
      yield* JobProcess.signalJob(recorded.pid, name);
    },
    (effect, entry, name) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not signal a background job", {
            jobId: entry.record.id,
            signal: name,
            cause,
          }),
        ),
      ),
  );

  /** Runs in the service's scope, so the caller going away does not cancel the SIGKILL. */
  const terminate = Effect.fn("BackgroundJobs.terminate")(function* (entry: Entry) {
    yield* signal(entry, "SIGTERM");
    const ended = yield* Deferred.await(entry.ended).pipe(Effect.timeoutOption(STOP_GRACE));
    if (Option.isNone(ended)) yield* signal(entry, "SIGKILL");
  }, Effect.forkIn(scope));

  const requestStop = Effect.fn("BackgroundJobs.requestStop")(function* (
    entry: Entry,
    by: StoppedBy,
  ) {
    if (entry.record.end !== undefined || entry.record.stoppedBy !== undefined) return;
    yield* update(entry, { stoppedBy: by });
    yield* terminate(entry);
  }, Effect.uninterruptible);

  const environmentFor = (threadId: ThreadId): NodeJS.ProcessEnv => ({
    ...stripAppImageRuntimeEnv(
      Object.fromEntries(
        Object.entries(serverEnvironment).filter(([key]) => !shouldExcludeTerminalEnvKey(key)),
      ),
    ),
    [AGENT_THREAD_ENV]: threadId,
  });

  const start: BackgroundJobs["Service"]["start"] = Effect.fn("BackgroundJobs.start")(
    function* (input) {
      if (platform === "win32") {
        return yield* new BackgroundJobError({ reason: "unsupported-platform" });
      }
      if (runningJobs(input.threadId).length >= BACKGROUND_JOBS_PER_THREAD) {
        return yield* new BackgroundJobError({ reason: "too-many-jobs" });
      }
      const cwd = yield* fs.stat(input.cwd).pipe(Effect.option);
      if (!path.isAbsolute(input.cwd) || Option.isNone(cwd) || cwd.value.type !== "Directory") {
        return yield* new BackgroundJobError({ reason: "invalid-cwd" });
      }
      const id = BackgroundJobId.make((yield* randomUuidV4).slice(0, 13));
      const folder = path.join(directory, id);
      const entry: Entry = {
        record: {
          version: 1,
          id,
          threadId: input.threadId,
          environmentId,
          title: TrimmedNonEmptyString.make(input.title.trim()),
          command: input.command,
          cwd: input.cwd,
          startedAt: yield* DateTime.now,
        },
        supervised: false,
        ended: yield* Deferred.make<void>(),
      };
      yield* Effect.gen(function* () {
        yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 });
        yield* update(entry, {});
        const env = environmentFor(input.threadId);
        // As a systemd service, a restart kills everything in the server's cgroup. A scope that
        // survives restarts, as terminals use, puts the job outside it.
        const wrapped = yield* agentScope.wrap({
          command: "/bin/sh",
          args: JobProcess.wrapperArgs(folder, input.command, LOG_ROTATE_BYTES),
          name: "job",
          env,
          survivesRestart: true,
        });
        const pid = yield* JobProcess.launch({ ...wrapped, cwd: input.cwd, env });
        yield* update(entry, { process: { pid, startTime: yield* processStartTime(pid) } });
      }).pipe(
        Effect.tapCause(() =>
          fs.remove(folder, { recursive: true, force: true }).pipe(Effect.ignore),
        ),
        Effect.mapError((cause) => new BackgroundJobError({ reason: "start-failed", cause })),
      );
      jobs.set(id, entry);
      yield* supervise(entry);
      yield* syncThread(input.threadId);
      return view(entry.record);
    },
    Effect.uninterruptible,
    starting.withPermits(1),
  );

  const stop: BackgroundJobs["Service"]["stop"] = Effect.fn("BackgroundJobs.stop")(function* ({
    threadId,
    jobId,
    by,
  }) {
    const entry = jobs.get(jobId);
    if (entry === undefined || entry.record.threadId !== threadId) {
      return yield* new BackgroundJobError({ reason: "not-found" });
    }
    if (entry.record.end !== undefined) return view(entry.record);
    yield* requestStop(entry, by).pipe(
      Effect.mapError((cause) => new BackgroundJobError({ reason: "stop-failed", cause })),
    );
    const ended = yield* Deferred.await(entry.ended).pipe(
      Effect.timeoutOption(Duration.sum(STOP_GRACE, KILL_WAIT)),
    );
    if (Option.isNone(ended)) return yield* new BackgroundJobError({ reason: "stop-failed" });
    return view(entry.record);
  });

  const load = Effect.fn("BackgroundJobs.load")(function* (name: string) {
    const record = yield* fs
      .readFileString(path.join(directory, name, "job.json"))
      .pipe(Effect.flatMap(decodeRecord));
    jobs.set(record.id, { record, supervised: false, ended: yield* Deferred.make<void>() });
  });
  const folders = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
  yield* Effect.forEach(
    folders,
    (name) =>
      load(name).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Skipping an unreadable background job", { name, cause }),
        ),
      ),
    { discard: true },
  );

  return BackgroundJobs.of({
    start,
    stop,
    list: Effect.fn("BackgroundJobs.list")((threadId) =>
      Effect.sync(() =>
        [...jobs.values()]
          .filter(({ record }) => threadId === undefined || record.threadId === threadId)
          .toSorted((left, right) => DateTime.Order(right.record.startedAt, left.record.startedAt))
          .map(({ record }) => view(record)),
      ),
    ),
    read: Effect.fn("BackgroundJobs.read")(function* ({ jobId, lines }) {
      const entry = jobs.get(jobId);
      if (entry === undefined) return yield* new BackgroundJobError({ reason: "not-found" });
      const text = yield* readTail(jobId).pipe(
        Effect.mapError((cause) => new BackgroundJobError({ reason: "read-failed", cause })),
      );
      return { job: view(entry.record), output: jobOutputTail(text, lines, READ_TAIL_CHARS) };
    }),
    stopThread: Effect.fn("BackgroundJobs.stopThread")(function* (threadId) {
      yield* Effect.forEach(
        runningJobs(threadId),
        (entry) =>
          requestStop(entry, "thread").pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not stop a background job", {
                jobId: entry.record.id,
                cause,
              }),
            ),
          ),
        { discard: true },
      );
    }),
    adopt: Effect.gen(function* () {
      const left = [...jobs.values()].filter((entry) => !entry.supervised);
      const unfinished = left.filter(({ record }) => record.end === undefined);
      yield* Effect.forEach(
        unfinished,
        (entry) =>
          supervise(entry).pipe(
            Effect.andThen(entry.record.stoppedBy === undefined ? Effect.void : terminate(entry)),
          ),
        { discard: true },
      );
      yield* Effect.forEach(new Set(unfinished.map(({ record }) => record.threadId)), syncThread, {
        discard: true,
      });
      yield* Effect.forEach(
        left.filter(({ record }) => record.end !== undefined),
        wake,
        { concurrency: "unbounded", discard: true },
      );
      yield* prune();
    }).pipe(Effect.withSpan("BackgroundJobs.adopt")),
  });
});

export const layer = Layer.effect(BackgroundJobs, make);
