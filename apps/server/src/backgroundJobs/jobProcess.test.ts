import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as JobProcess from "./jobProcess.ts";

const killLeftover = (pipe: string, pid: number) =>
  Effect.when(JobProcess.signalJob(pid, "SIGKILL"), JobProcess.isAlive(pipe)).pipe(Effect.ignore);

const makeJobFolder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-job-process-" });
  const file = (name: string) => path.join(folder, name);
  return {
    file,
    read: (name: string) => fs.readFileString(file(name)),
    makePipe: (name: string) => spawner.exitCode(ChildProcess.make("mkfifo", [file(name)])),
    launch: (command: string, logBytes: number) =>
      Effect.acquireRelease(
        JobProcess.launch({
          command: "/bin/sh",
          args: JobProcess.wrapperArgs(folder, command, logBytes),
          cwd: folder,
          env: process.env,
        }),
        (pid) => killLeftover(file(JobProcess.PIPE_FILE), pid),
      ),
  };
});

it.effect("a running job's output reaches its log at once", () =>
  Effect.gen(function* () {
    const job = yield* makeJobFolder;
    // With a pipe in the log's place, a read ends as soon as the copier has written once.
    yield* job.makePipe(JobProcess.LOG_FILE);
    yield* job.makePipe("gate");
    yield* job.launch("echo first; cat gate", 1_000_000);
    assert.equal(yield* job.read(JobProcess.LOG_FILE), "first\n");
    assert.isTrue(yield* JobProcess.isAlive(job.file(JobProcess.PIPE_FILE)));
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(job.file("gate"), "second\n");
    assert.equal(yield* job.read(JobProcess.LOG_FILE), "second\n");
    assert.equal(yield* job.read(JobProcess.LOG_FILE), "");
    yield* JobProcess.pipeClosed(job.file(JobProcess.PIPE_FILE));
    assert.equal(yield* job.read(JobProcess.EXIT_FILE), "0\n");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a log that the last output fills keeps that output", () =>
  Effect.gen(function* () {
    const job = yield* makeJobFolder;
    yield* job.launch("echo the end", 4);
    yield* JobProcess.pipeClosed(job.file(JobProcess.PIPE_FILE));
    assert.equal(yield* job.read(JobProcess.LOG_FILE), "the end\n");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a long log keeps its end and drops its start", () =>
  Effect.gen(function* () {
    const job = yield* makeJobFolder;
    yield* job.launch("seq 1 200000; printf last", 200_000);
    yield* JobProcess.pipeClosed(job.file(JobProcess.PIPE_FILE));
    const current = yield* job.read(JobProcess.LOG_FILE);
    const older = yield* job.read(JobProcess.OLD_LOG_FILE);
    assert.match(current, /^\[T3 Code: earlier output is in output\.log\.1/);
    const output = `${Array.from({ length: 200_000 }, (_, index) => `${index + 1}\n`).join("")}last`;
    const kept = [older, current].map((text) => text.replace(/^\[T3 Code: .*\n/, ""));
    assert.isTrue(current.endsWith("last"));
    assert.isTrue(output.endsWith(kept.join("")));
    // A log goes over its limit by at most the one chunk that reached it.
    assert.isBelow(current.length, 200_000 + 65_536 + 100);
    assert.isBelow(older.length, 200_000 + 65_536 + 100);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
