import {
  BackgroundJob,
  BackgroundJobId,
  BACKGROUND_JOBS_PER_THREAD,
} from "@t3tools/contracts/backgroundJobs";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as BackgroundJobs from "../../../backgroundJobs/BackgroundJobs.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const DEFAULT_LOG_LINES = 50;
const MAX_LOG_LINES = 500;
const MAX_COMMAND_LENGTH = 8_000;

const StartJobTool = Tool.make("t3_job_start", {
  description: `Run a long shell command (build, test suite, training, download) as a background job. It outlives this turn, your session and T3 Code restarts, unlike your own background commands. Its end wakes this thread with the exit code and last output, so end your turn; don't poll. Up to ${BACKGROUND_JOBS_PER_THREAD} per thread. stdin is empty. \`cwd\` defaults to this thread's folder.`,
  parameters: Schema.Struct({
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
    command: TrimmedNonEmptyString.check(Schema.isMaxLength(MAX_COMMAND_LENGTH)),
    cwd: Schema.optional(TrimmedNonEmptyString),
  }),
  success: BackgroundJob,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    BackgroundJobs.BackgroundJobs,
    ThreadManagementService.ThreadManagementService,
    ProjectService.ProjectService,
    Digest.Digest,
  ],
})
  .annotate(Tool.Title, "Start a background job")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutBackgroundJobs);

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  BackgroundJobs.BackgroundJobs,
  ThreadManagementService.ThreadManagementService,
];

const ListJobsTool = Tool.make("t3_job_list", {
  description: "List this thread's background jobs, newest first, or every thread's.",
  parameters: Schema.Struct({ allThreads: Schema.optional(Schema.Boolean) }),
  success: Schema.Struct({ jobs: Schema.Array(BackgroundJob) }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "List background jobs")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutBackgroundJobs);

const ReadJobTool = Tool.make("t3_job_read", {
  description: `A background job's status and the last \`lines\` (${DEFAULT_LOG_LINES}) of its output. The whole log is at \`logPath\`.`,
  parameters: Schema.Struct({
    jobId: BackgroundJobId,
    lines: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_LOG_LINES })),
    ),
  }),
  success: Schema.Struct({ job: BackgroundJob, output: Schema.String }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Read a background job")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutBackgroundJobs);

const StopJobTool = Tool.make("t3_job_stop", {
  description:
    "Stop one of this thread's background jobs: SIGTERM, then SIGKILL after 10 s. Returns once it has ended.",
  parameters: Schema.Struct({ jobId: BackgroundJobId }),
  success: BackgroundJob,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
})
  .annotate(Tool.Title, "Stop a background job")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutBackgroundJobs);

export const JobsToolkit = Toolkit.make(StartJobTool, ListJobsTool, ReadJobTool, StopJobTool);
