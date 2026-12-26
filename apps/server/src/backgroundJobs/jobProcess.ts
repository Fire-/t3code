// oxlint-disable effecttsgo/node-builtin-import -- a job needs its own session, and its named pipe needs a non-blocking open; Effect's spawner and file system offer neither
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class JobProcessError extends Schema.TaggedError<JobProcessError>()("JobProcessError", {
  operation: Schema.Literals(["launch", "probe", "watch", "signal"]),
  exitCode: Schema.optional(Schema.NullOr(Schema.Int)),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.operation) {
      case "launch":
        return "The job's wrapper did not start.";
      case "signal":
        return "The job's process group could not be signalled.";
      default:
        return "The job's pipe could not be read.";
    }
  }
}

export const PIPE_FILE = "alive";
export const EXIT_FILE = "exit";
export const LOG_FILE = "output.log";
export const OLD_LOG_FILE = "output.log.1";

/**
 * Runs `$2` for job folder `$1`. Only this shell holds the pipe, so it closes however the job ends.
 * It outlives a SIGTERM to record the exit code; the copier outlives it to keep the last output.
 * One `dd` per read, because macOS's `dd` holds output back until it exits. A log over `$3` bytes
 * rotates only when more output comes, so `output.log` always has the end.
 */
const WRAPPER = String.raw`
dir=$1
trap : HUP INT TERM
mkfifo -m 600 "$dir/alive" && exec 3<>"$dir/alive" || exit 1
echo ready
exec >/dev/null
shell=/bin/sh
[ -x /bin/bash ] && shell=/bin/bash
copy() {
  trap '' HUP INT TERM
  log=$dir/output.log
  next=$log
  size=0
  while :; do
    copied=$(LC_ALL=C dd bs=65536 count=1 2>&1 >>"$next")
    copied=${"$"}{copied##*records out?}
    copied=${"$"}{copied%% byte*}
    case $copied in 0 | '' | *[!0-9]*) break ;; esac
    if [ "$next" != "$log" ]; then
      mv -f "$log" "$log.1"
      mv -f "$next" "$log"
      next=$log
      size=0
    fi
    size=$((size + copied))
    if [ "$size" -ge "$2" ]; then
      next=$log.next
      echo '[T3 Code: earlier output is in output.log.1; anything older was dropped]' >"$next"
    fi
  done
  [ "$next" = "$log" ] || rm -f "$next"
  cat >/dev/null
}
{
  trap : HUP INT TERM
  "$shell" -c "$2"
  echo $? >"$dir/exit.tmp" && mv -f "$dir/exit.tmp" "$dir/exit"
} </dev/null 2>&1 3>&- | copy "$dir" "$3" 3>&-
`;

export const wrapperArgs = (dir: string, command: string, logBytes: number) => [
  "-c",
  WRAPPER,
  "t3-job",
  dir,
  command,
  String(logBytes),
];

/** Starts the wrapper in its own session. Succeeds with its pid once the wrapper holds the pipe. */
export const launch = (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}) =>
  Effect.callback<number, JobProcessError>((resume) => {
    const failed = (cause: unknown) =>
      resume(Effect.fail(new JobProcessError({ operation: "launch", cause })));
    try {
      const child = NodeChildProcess.spawn(input.command, input.args, {
        cwd: input.cwd,
        env: input.env,
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      child.once("error", failed);
      child.once("exit", (exitCode) =>
        resume(Effect.fail(new JobProcessError({ operation: "launch", exitCode }))),
      );
      child.stdout.once("data", () => {
        child.stdout.destroy();
        child.unref();
        resume(Effect.succeed(child.pid!));
      });
    } catch (cause) {
      failed(cause);
    }
  });

const holdsPipe = (pipePath: string) => {
  let pipe: number;
  try {
    pipe = NodeFS.openSync(pipePath, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw cause;
  }
  try {
    return NodeFS.readSync(pipe, Buffer.alloc(1)) > 0;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "EAGAIN") return true;
    throw cause;
  } finally {
    NodeFS.closeSync(pipe);
  }
};

/** Whether the job's wrapper still holds its pipe. A process that reused its pid never does. */
export const isAlive = (pipePath: string) =>
  Effect.try({
    try: () => holdsPipe(pipePath),
    catch: (cause) => new JobProcessError({ operation: "probe", cause }),
  });

export const signalJob = (pid: number, signal: NodeJS.Signals) =>
  Effect.try({
    try: () => signalProcessGroup(pid, signal),
    catch: (cause) => new JobProcessError({ operation: "signal", cause }),
  });

/**
 * Waits until the pipe closes. A small shell blocks on it, because Node never reports the end of a
 * named pipe on macOS. Holding the write end while opening the read end keeps the open from
 * blocking when the job has just ended.
 */
export const pipeClosed = (pipePath: string) =>
  Effect.callback<void, JobProcessError>((resume) => {
    const failed = (cause: unknown) =>
      resume(Effect.fail(new JobProcessError({ operation: "watch", cause })));
    const opened: Array<number> = [];
    try {
      opened.push(NodeFS.openSync(pipePath, NodeFS.constants.O_RDWR));
      const reader = NodeFS.openSync(pipePath, NodeFS.constants.O_RDONLY);
      opened.push(reader);
      const child = NodeChildProcess.spawn("/bin/sh", ["-c", "read -r _"], {
        stdio: [reader, "ignore", "ignore"],
      });
      child.once("error", failed);
      child.once("exit", () => resume(Effect.void));
      return Effect.sync(() => void child.kill());
    } catch (cause) {
      failed(cause);
    } finally {
      for (const fd of opened) NodeFS.closeSync(fd);
    }
  });
