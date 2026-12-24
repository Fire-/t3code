import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import { providerAutoRetryFailureMessage } from "./providerAutoRetry.ts";

const continuedRunId = (run: OrchestrationV2Run): RunId | undefined =>
  run.autoRetryContinuationOfRunId ??
  run.usageLimitContinuationOfRunId ??
  run.restartContinuationOfRunId;

/** `run` and the runs it continued without anyone asking, newest first. */
export function automaticContinuationChain(
  run: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
): readonly [OrchestrationV2Run, ...Array<OrchestrationV2Run>] {
  const byId = new Map(runs.map((candidate) => [candidate.id, candidate]));
  const chain: [OrchestrationV2Run, ...Array<OrchestrationV2Run>] = [run];
  const seen = new Set([run.id]);
  let current = run;
  for (;;) {
    const sourceId = continuedRunId(current);
    const source = sourceId === undefined ? undefined : byId.get(sourceId);
    if (source === undefined || seen.has(source.id)) return chain;
    seen.add(source.id);
    chain.push(source);
    current = source;
  }
}

export const isContinuedAutomatically = (runId: RunId, runs: ReadonlyArray<OrchestrationV2Run>) =>
  runs.some((run) => continuedRunId(run) === runId);

/**
 * Ids of the notice that a run another thread started has ended. The failure notice and
 * `notifyOnCompletion` share them, so a run that qualifies for both wakes its starter once.
 */
export function runEndedNoticeIds(input: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly threadId: ThreadId;
  readonly runId: RunId;
}) {
  const key = `${input.environmentId ?? "here"}:${input.threadId}:${input.runId}`;
  return {
    commandId: CommandId.make(`server:launch-notice:${key}`),
    messageId: MessageId.make(`message:launch-notice:${key}`),
  };
}

/** What the thread that started `run`, or the run it continues, reads when it fails for good. */
export function runFailureNoticeText(input: {
  readonly thread: { readonly id: ThreadId; readonly title: string };
  readonly run: OrchestrationV2Run;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): string {
  const { thread, run, runs, turnItems } = input;
  const chain = automaticContinuationChain(run, runs);
  const started = chain.at(-1) ?? run;
  // A restart resumes an attempt; only a failure makes another one.
  const attempts =
    1 +
    chain.filter((link) => link !== started && link.restartContinuationOfRunId === undefined)
      .length;
  const failure = latestRootProviderFailure(run, turnItems);
  const summary =
    providerAutoRetryFailureMessage(failure?.message ?? "").replace(/\.$/u, "") ||
    "the provider gave no details";
  return `The run you started in thread ${thread.id} (${JSON.stringify(thread.title)}) failed. Run: ${started.id}. Error (${failure?.class ?? "unknown"}): ${summary}. Attempts made: ${attempts}. Read it with t3_thread_read threadId ${thread.id}.`;
}
