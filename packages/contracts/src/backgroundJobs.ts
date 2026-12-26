import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const BackgroundJobId = TrimmedNonEmptyString.pipe(Schema.brand("BackgroundJobId"));
export type BackgroundJobId = typeof BackgroundJobId.Type;

/** A running job as its thread lists it. */
export const ThreadBackgroundJob = Schema.Struct({
  id: BackgroundJobId,
  title: TrimmedNonEmptyString,
  command: Schema.String,
  startedAt: IsoDateTime,
});
export type ThreadBackgroundJob = typeof ThreadBackgroundJob.Type;

/** `lost`: the job ended without leaving an exit code, such as in a reboot or a SIGKILL. */
export const BackgroundJobStatus = Schema.Literals(["running", "exited", "stopped", "lost"]);
export type BackgroundJobStatus = typeof BackgroundJobStatus.Type;

export const BackgroundJob = Schema.Struct({
  jobId: BackgroundJobId,
  threadId: ThreadId,
  environmentId: EnvironmentId,
  title: TrimmedNonEmptyString,
  command: Schema.String,
  cwd: Schema.String,
  status: BackgroundJobStatus,
  exitCode: Schema.NullOr(Schema.Int),
  startedAt: IsoDateTime,
  endedAt: Schema.NullOr(IsoDateTime),
  logPath: Schema.String,
});
export type BackgroundJob = typeof BackgroundJob.Type;

export const BackgroundJobStopInput = Schema.Struct({
  threadId: ThreadId,
  jobId: BackgroundJobId,
});
export type BackgroundJobStopInput = typeof BackgroundJobStopInput.Type;

export const BACKGROUND_JOBS_PER_THREAD = 8;

export class BackgroundJobError extends Schema.TaggedError<BackgroundJobError>()(
  "BackgroundJobError",
  {
    reason: Schema.Literals([
      "unsupported-platform",
      "too-many-jobs",
      "invalid-cwd",
      "not-found",
      "start-failed",
      "read-failed",
      "stop-failed",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "unsupported-platform":
        return "Background jobs do not run on Windows servers.";
      case "too-many-jobs":
        return `This thread already runs ${BACKGROUND_JOBS_PER_THREAD} background jobs. Stop one first.`;
      case "invalid-cwd":
        return "The working directory must be an absolute path to an existing directory.";
      case "not-found":
        return "No such background job.";
      case "start-failed":
        return "The background job could not be started.";
      case "read-failed":
        return "The background job's log could not be read.";
      case "stop-failed":
        return "The background job is still running after SIGKILL.";
    }
  }
}
