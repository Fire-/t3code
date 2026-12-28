import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { BACKGROUND_JOBS_PER_THREAD, type BackgroundJob } from "@t3tools/contracts/backgroundJobs";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { makeThread } from "../../testkit/PersistenceFixtures.ts";
import { makeScheduledTaskServiceLayer } from "../../testkit/ScheduledTaskHarness.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BackgroundJobs from "./BackgroundJobs.ts";
import * as JobProcess from "./jobProcess.ts";

const threadId = ThreadId.make("thread:jobs");
type Wake = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

const pidIn = (record: string) => Number(/"pid":(\d+)/.exec(record)?.[1]);

/** One state folder and database that several servers in turn can run on. */
const makeHost = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const sql = yield* SqlClient.SqlClient;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-jobs-" });
  const hostScope = yield* Effect.scope;
  const wakes = yield* Queue.unbounded<Wake>();
  const layerServer = BackgroundJobs.layer.pipe(
    Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
    Layer.provideMerge(
      makeScheduledTaskServiceLayer({
        sql,
        decorateThreadManagement: (real) => ({
          ...real,
          dispatch: (command) =>
            real
              .dispatch(command)
              .pipe(
                Effect.tap(() =>
                  command.type === "message.dispatch" ? Queue.offer(wakes, command) : Effect.void,
                ),
              ),
        }),
      }),
    ),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:jobs")),
        getDescriptor: Effect.die("unused getDescriptor"),
      }),
    ),
    Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );
  yield* Effect.gen(function* () {
    const now = yield* DateTime.now;
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make("seed:thread:jobs"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: makeThread(threadId, now, { projectId: ProjectId.make("project:jobs") }),
        },
      ],
    });
  }).pipe(Effect.provide(layerServer));

  return {
    wakes,
    layerServer,
    start: Effect.fn(function* (title: string, command: string) {
      const jobs = yield* BackgroundJobs.BackgroundJobs;
      const job = yield* jobs.start({ threadId, title, command, cwd: baseDir });
      const folder = path.dirname(job.logPath);
      // A failed test leaves no process behind.
      yield* Scope.addFinalizer(
        hostScope,
        Effect.gen(function* () {
          if (!(yield* JobProcess.isAlive(path.join(folder, JobProcess.PIPE_FILE)))) return;
          const record = yield* fs.readFileString(path.join(folder, "job.json"));
          yield* JobProcess.signalJob(pidIn(record), "SIGKILL");
        }).pipe(Effect.ignore),
      );
      return job;
    }),
    shownJobs: Effect.gen(function* () {
      const { thread } = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
      return (thread.backgroundJobs ?? []).map((job) => job.title).toSorted();
    }),
    /** Named pipes in the jobs' folder: a read or write waits for the other side. */
    makePipe: (name: string) =>
      spawner.exitCode(ChildProcess.make("mkfifo", [path.join(baseDir, name)])),
    readPipe: (name: string) => fs.readFileString(path.join(baseDir, name)),
    writePipe: (name: string, text: string) =>
      fs.writeFileString(path.join(baseDir, name), text, { flag: "r+" }),
    ended: (job: BackgroundJob) =>
      JobProcess.pipeClosed(path.join(path.dirname(job.logPath), JobProcess.PIPE_FILE)),
    readRecord: (job: BackgroundJob) =>
      fs.readFileString(path.join(path.dirname(job.logPath), "job.json")),
    writeRecord: (job: BackgroundJob, text: string) =>
      fs.writeFileString(path.join(path.dirname(job.logPath), "job.json"), text),
  };
});

const layerHost = Layer.mergeAll(SqlitePersistence.layerMemory, NodeServices.layer);

it.effect("a restarted server takes up each job where it is and wakes the thread once", () =>
  Effect.gen(function* () {
    const host = yield* makeHost;
    yield* host.makePipe("survivor");
    yield* host.makePipe("finished");
    const jobs = yield* Effect.gen(function* () {
      const started = {
        survivor: yield* host.start("Survivor", "cat survivor; exit 3"),
        finished: yield* host.start("Finished", "echo 'Bearer abcdefghijklmnop'; cat finished"),
        killed: yield* host.start("Killed", "exec sleep 1000"),
        reused: yield* host.start("Reused pid", "exec sleep 1000"),
      };
      assert.deepEqual(yield* host.shownJobs, ["Finished", "Killed", "Reused pid", "Survivor"]);
      return started;
    }).pipe(Effect.provide(host.layerServer));

    const survivorPid = pidIn(yield* host.readRecord(jobs.survivor));
    yield* host.writePipe("finished", "all good\n");
    yield* host.ended(jobs.finished);
    yield* JobProcess.signalJob(pidIn(yield* host.readRecord(jobs.killed)), "SIGKILL");
    yield* host.ended(jobs.killed);
    const reused = yield* host.readRecord(jobs.reused);
    yield* JobProcess.signalJob(pidIn(reused), "SIGKILL");
    yield* host.ended(jobs.reused);
    // Its stop had been asked for, so the next server would signal whatever has its pid now.
    yield* host.writeRecord(
      jobs.reused,
      reused.replace(/"process":\{"pid":\d+/, `"stoppedBy":"user","process":{"pid":${survivorPid}`),
    );

    yield* Effect.gen(function* () {
      yield* (yield* BackgroundJobs.BackgroundJobs).adopt;
      const byTitle = new Map(
        (yield* Queue.takeN(host.wakes, 3)).map((wake) => [wake.text.split('"')[1], wake]),
      );
      const finished = byTitle.get("Finished");
      assert.equal(finished?.notification?.outcome, "completed");
      assert.include(finished?.text, "exit code 0");
      assert.include(finished?.text, "all good");
      assert.include(finished?.text, jobs.finished.logPath);
      assert.notInclude(finished?.text, "abcdefghijklmnop");
      assert.equal(byTitle.get("Killed")?.notification?.outcome, "unknown");
      assert.equal(byTitle.get("Reused pid")?.notification?.outcome, "cancelled");
      assert.deepEqual(yield* host.shownJobs, ["Survivor"]);

      yield* host.writePipe("survivor", "still here\n");
      const survivor = yield* Queue.take(host.wakes);
      assert.equal(survivor.notification?.outcome, "failed");
      assert.include(survivor.text, "exit code 3");
      assert.include(survivor.text, "still here");
      assert.deepEqual(yield* host.shownJobs, []);
    }).pipe(Effect.provide(host.layerServer));

    yield* Effect.gen(function* () {
      yield* (yield* BackgroundJobs.BackgroundJobs).adopt;
      const { messages } = yield* (yield* Orchestrator.OrchestratorV2).getThreadRecords(threadId, [
        "messages",
      ]);
      assert.lengthOf(messages, 4);
    }).pipe(Effect.provide(host.layerServer));
  }).pipe(Effect.scoped, Effect.provide(layerHost)),
);

it.effect("stop kills a job that ignores SIGTERM, with everything it started", () =>
  Effect.gen(function* () {
    const host = yield* makeHost;
    yield* host.makePipe("signals");
    yield* Effect.gen(function* () {
      const jobs = yield* BackgroundJobs.BackgroundJobs;
      const job = yield* host.start(
        "Stubborn",
        "trap 'echo asked >signals' TERM; echo ready >signals; while :; do sleep 1000; done",
      );
      assert.equal(yield* host.readPipe("signals"), "ready\n");
      const elsewhere = yield* Effect.flip(
        jobs.stop({ threadId: ThreadId.make("thread:other"), jobId: job.jobId, by: "agent" }),
      );
      assert.equal(elsewhere.reason, "not-found");

      const stopping = yield* Effect.forkChild(
        jobs.stop({ threadId, jobId: job.jobId, by: "agent" }),
      );
      assert.equal(yield* host.readPipe("signals"), "asked\n");
      yield* TestClock.adjust("10 seconds");
      const stopped = yield* Fiber.join(stopping);
      assert.equal(stopped.status, "stopped");
      assert.isNull(stopped.exitCode);
      const pid = pidIn(yield* host.readRecord(job));
      assert.throws(() => process.kill(-pid, 0), /ESRCH/);
    }).pipe(Effect.provide(host.layerServer));
  }).pipe(Effect.scoped, Effect.provide(layerHost)),
);

it.effect("a thread runs only so many jobs at once, and stopping the thread ends them", () =>
  Effect.gen(function* () {
    const host = yield* makeHost;
    yield* Effect.gen(function* () {
      const jobs = yield* BackgroundJobs.BackgroundJobs;
      const started = yield* Effect.all(
        Array.from({ length: BACKGROUND_JOBS_PER_THREAD }, () => host.start("Job", "sleep 1000")),
      );
      const refused = yield* Effect.flip(host.start("One too many", "sleep 1000"));
      assert.equal(refused.reason, "too-many-jobs");

      yield* jobs.stopThread(threadId);
      yield* Effect.forEach(started, host.ended);
      yield* Effect.forEach(started, ({ jobId }) => jobs.stop({ threadId, jobId, by: "agent" }));
      assert.lengthOf(
        (yield* jobs.list(threadId)).filter((job) => job.status === "stopped"),
        BACKGROUND_JOBS_PER_THREAD,
      );
    }).pipe(Effect.provide(host.layerServer));
  }).pipe(Effect.scoped, Effect.provide(layerHost)),
);

it.effect("a job gets the person's environment without the server's own variables", () =>
  Effect.gen(function* () {
    const host = yield* makeHost;
    yield* Effect.gen(function* () {
      const jobs = yield* BackgroundJobs.BackgroundJobs;
      const job = yield* host.start("Environment", "env");
      yield* host.ended(job);
      const { output } = yield* jobs.read({ jobId: job.jobId, lines: 500 });
      const names = output.split("\n").map((line) => line.split("=")[0]!);
      assert.include(names, "EDITOR");
      assert.deepEqual(
        names.filter((name) => /^(?:T3CODE_|VITE_|PORT$)/.test(name)),
        ["T3CODE_THREAD_ID"],
      );
    }).pipe(Effect.provide(host.layerServer));
  }).pipe(
    Effect.scoped,
    Effect.provide(layerHost),
    Effect.provideService(HostProcess.Environment, {
      PATH: process.env.PATH,
      EDITOR: "vi",
      PORT: "3773",
      T3CODE_HOME: "/live",
      T3CODE_DEV_AUTH_TOKEN: "token",
      T3CODE_THREAD_ID: "thread:server",
      VITE_DEV_SERVER_URL: "http://localhost",
    }),
  ),
);
