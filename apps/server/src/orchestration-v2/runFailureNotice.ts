import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  PROVIDER_AUTO_RETRY_NOTICE_TITLE,
  providerAutoRetryFailureMessage,
} from "./providerAutoRetry.ts";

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
 * A thread whose message only joined the run gets ids of its own.
 */
export function runEndedNoticeIds(input: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly joinedBy?: ThreadId | undefined;
}) {
  const joined = input.joinedBy === undefined ? "" : `:${input.joinedBy}`;
  const key = `${input.environmentId ?? "here"}:${input.threadId}:${input.runId}${joined}`;
  return {
    commandId: CommandId.make(`server:launch-notice:${key}`),
    messageId: MessageId.make(`message:launch-notice:${key}`),
  };
}

/** The threads whose messages started or joined any run of `chain`, each once. */
export function runSenders(
  chain: ReadonlyArray<OrchestrationV2Run>,
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): ReadonlyArray<{ readonly threadId: ThreadId; readonly started: boolean }> {
  const startedBy = chain.at(-1)?.userMessageId;
  const senders = new Map<ThreadId, boolean>();
  for (const message of messages) {
    // A wake names the thread it reports on, which asked nothing of this run.
    if (message.notification !== undefined || message.delegatedCompletion !== undefined) continue;
    const { senderThreadId } = message;
    if (senderThreadId === undefined || senderThreadId === message.threadId) continue;
    senders.set(senderThreadId, senders.get(senderThreadId) === true || message.id === startedBy);
  }
  return [...senders].map(([threadId, started]) => ({ threadId, started }));
}

/** What ended a pending automatic retry without running it, or undefined if `command` cannot. */
export function autoRetryCancellation(
  command: OrchestrationV2ServerCommand,
): { readonly how: string; readonly byThreadId?: ThreadId } | undefined {
  switch (command.type) {
    case "thread.metadata.update":
      return command.cancelAutoRetryOfRunId === undefined ? undefined : { how: "by the user" };
    case "thread.stop":
    case "run.interrupt":
      return command.stoppedBy === undefined
        ? { how: "by the user" }
        : {
            how: `by the agent in thread ${command.stoppedBy.threadId}`,
            byThreadId: command.stoppedBy.threadId,
          };
    case "thread.archive":
      return { how: "when the thread was archived" };
    case "thread.settle":
      return { how: "when the thread was settled" };
    case "thread.snooze":
    case "thread.group.set":
      return { how: "when the thread was snoozed" };
    case "thread.model-selection.set":
    case "provider.switch":
      return { how: "when the thread's model was changed" };
    default:
      return undefined;
  }
}

/**
 * Whether `run` failed for good because its scheduled retry was cancelled. The orchestrator sends
 * that notice, since only the command says who cancelled. A newer run replaced the retry instead.
 */
export const autoRetryWasCancelled = (input: {
  readonly run: OrchestrationV2Run;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}) =>
  input.turnItems.some(
    (item) =>
      item.type === "system_notice" &&
      item.runId === input.run.id &&
      item.title === PROVIDER_AUTO_RETRY_NOTICE_TITLE,
  ) && !input.runs.some((run) => run.ordinal > input.run.ordinal);

/** What a thread that sent `run`, or a run it continues, reads when it fails for good. */
export function runFailureNoticeText(input: {
  readonly thread: { readonly id: ThreadId; readonly title: string };
  readonly run: OrchestrationV2Run;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly joined?: boolean;
  readonly retryCancelled?: string | undefined;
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
  const relation = input.joined === true ? "your message joined" : "you started";
  const cancelled =
    input.retryCancelled === undefined
      ? ""
      : ` Its automatic retry was cancelled ${input.retryCancelled}.`;
  return `The run ${relation} in thread ${thread.id} (${JSON.stringify(thread.title)}) failed. Run: ${started.id}. Error (${failure?.class ?? "unknown"}): ${summary}. Attempts made: ${attempts}.${cancelled} Read it with t3_thread_read threadId ${thread.id}.`;
}
