import type { BackgroundJobError } from "@t3tools/contracts/backgroundJobs";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";

import * as BackgroundJobs from "../../../backgroundJobs/BackgroundJobs.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as TaskFolders from "../../../workspace/TaskFolders.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { DEFAULT_LOG_LINES, JobsToolkit } from "./tools.ts";

const refused = (error: BackgroundJobError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "start-failed" ||
      error.reason === "read-failed" ||
      error.reason === "stop-failed"
        ? "orchestration_error"
        : "invalid_request",
    message: error.message,
  });

const NOT_APPROVED: Record<Exclude<McpClientInput.Approval, "accepted">, string> = {
  // Never read: the question is this call's answer.
  asked: "Waiting for approval.",
  declined: "The user declined this background job.",
  unconfirmed: "The user has not approved this background job.",
  unavailable:
    "Below full access a background job needs the user's approval, and this client cannot ask for it. Run the command with your own tools.",
};

const callingThread = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  return yield* McpInvocationContext.requireThreadScope(scope, "This tool");
});

/** Below full access the agent's own commands wait for a person, so its jobs do too. */
const requireApproval = Effect.fn("JobsToolkit.requireApproval")(function* (job: {
  readonly command: string;
  readonly cwd: string;
}) {
  const digest = yield* Digest.Digest;
  // The answer counts for this exact command and folder.
  const state = yield* digest
    .digest(Digest.sha256, new TextEncoder().encode(`${job.cwd}\0${job.command}`))
    .pipe(Effect.map(Hex.encode), Effect.mapError(unavailable));
  const answer = yield* McpClientInput.askApproval({
    key: "background-job",
    state,
    message: `Run this command as a background job?\n\n${job.command}\n\nFolder: ${job.cwd}`,
  });
  if (answer === "accepted") return;
  return yield* new OrchestratorMcpFailure({
    code: "capability_denied",
    message: NOT_APPROVED[answer],
  });
});

export const layer = McpToolAccess.toLayer(JobsToolkit, {
  t3_job_start: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* callingThread;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const projects = yield* ProjectService.ProjectService;
      const jobs = yield* BackgroundJobs.BackgroundJobs;
      const thread = yield* threads
        .getThreadShell(scope.thread.threadId)
        .pipe(Effect.mapError(unavailable));
      if (thread === null) return yield* unavailable();
      const cwd =
        input.cwd ??
        thread.worktreePath ??
        Option.getOrUndefined(
          yield* projects.getById(thread.projectId).pipe(Effect.mapError(unavailable)),
        )?.workspaceRoot;
      if (cwd === undefined) return yield* unavailable();
      if (
        TaskFolders.projectCommandsForAgent(thread.linkOrigin, thread, scope.runtimeModeCeiling) !==
        "permitted"
      ) {
        yield* requireApproval({ command: input.command, cwd });
      }
      return yield* jobs
        .start({ threadId: thread.id, title: input.title, command: input.command, cwd })
        .pipe(Effect.mapError(refused));
    }),
  ),
  t3_job_list: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* callingThread;
      const jobs = yield* BackgroundJobs.BackgroundJobs;
      return {
        jobs: yield* jobs.list(input.allThreads === true ? undefined : scope.thread.threadId),
      };
    }),
  ),
  t3_job_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJobs.BackgroundJobs;
      return yield* jobs
        .read({ jobId: input.jobId, lines: input.lines ?? DEFAULT_LOG_LINES })
        .pipe(Effect.mapError(refused));
    }),
  ),
  t3_job_stop: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* callingThread;
      const jobs = yield* BackgroundJobs.BackgroundJobs;
      return yield* jobs
        .stop({ threadId: scope.thread.threadId, jobId: input.jobId, by: "agent" })
        .pipe(Effect.mapError(refused));
    }),
  ),
});
