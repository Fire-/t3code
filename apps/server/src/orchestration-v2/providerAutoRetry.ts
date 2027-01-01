import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AutoRetry,
  type OrchestrationV2Command,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  PROVIDER_AUTO_RETRY_MAX_ATTEMPTS,
} from "@t3tools/contracts/orchestrationV2";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { continuationStartRetryDelayMs } from "./RestartBackgroundNote.ts";

export const PROVIDER_AUTO_RETRY_BACKOFF_MS = [60_000, 180_000, 600_000] as const;
export const PROVIDER_AUTO_RETRY_MAX_HINT_MS = 6 * 60 * 60 * 1000;
export const PROVIDER_AUTO_RETRY_JITTER = 0.1;

export type ProviderAutoRetryDelaySource = "reset_at" | "backoff";

export interface ProviderAutoRetryDelay {
  readonly retryAtMs: number;
  readonly source: ProviderAutoRetryDelaySource;
}

const MAX_FAILURE_MESSAGE_LENGTH = 500;

export function providerAutoRetryFailureMessage(message: string): string {
  const flattened = message.replace(/\s+/gu, " ").trim();
  if (flattened.length <= MAX_FAILURE_MESSAGE_LENGTH) return flattened;
  return `${flattened.slice(0, MAX_FAILURE_MESSAGE_LENGTH - 1)}…`;
}

export const providerAutoRetryArmCommandId = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly attempt: number;
}) =>
  CommandId.make(`command:provider-auto-retry:${input.threadId}:${input.runId}:${input.attempt}`);

export function providerAutoRetryAttemptForRun(
  run: Pick<OrchestrationV2Run, "autoRetryAttempt">,
): number | null {
  const next = (run.autoRetryAttempt ?? 0) + 1;
  return next <= PROVIDER_AUTO_RETRY_MAX_ATTEMPTS ? next : null;
}

export type ProviderAutoRetryProjection = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "providerTurns" | "providerThreads" | "turnItems" | "runtimeRequests"
>;

export interface ProviderAutoRetryEligibility {
  readonly run: OrchestrationV2Run;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly attempt: number;
}

/** The scheduler and awareness snapshot use this same pure retry decision. */
export function providerAutoRetryEligibility(input: {
  readonly projection: ProviderAutoRetryProjection;
  readonly runId: RunId;
  readonly nowMs: number;
  readonly hasRunInterruptRequest: boolean;
}): ProviderAutoRetryEligibility | null {
  const { projection, runId, nowMs, hasRunInterruptRequest } = input;
  const run = projection.runs.find((candidate) => candidate.id === runId);
  if (run === undefined || run.status !== "failed") return null;
  if (projection.thread.autoRetry?.sourceRunId === runId) return null;
  if (
    projection.thread.deletedAt !== null ||
    projection.thread.archivedAt !== null ||
    projection.thread.settledOverride === "settled" ||
    projection.thread.providerInstanceId !== run.providerInstanceId
  )
    return null;
  if (
    projection.thread.snoozedUntil != null &&
    DateTime.toEpochMillis(projection.thread.snoozedUntil) > nowMs
  )
    return null;
  if (
    latestExecutedRun(projection.runs)?.id !== runId ||
    projection.runs.some((candidate) => candidate.status === "queued") ||
    projection.runtimeRequests.some((request) => request.status === "pending") ||
    hasRunInterruptRequest
  )
    return null;
  if (
    run.restartContinuationOfRunId !== undefined &&
    continuationStartRetryDelayMs(run, projection) !== undefined
  )
    return null;
  const failure = latestRootProviderFailure(run, projection.turnItems);
  if (failure === null || failure.retryable !== true || failure.class === "usage_limit")
    return null;
  const attempt = providerAutoRetryAttemptForRun(run);
  if (attempt === null) return null;
  return { run, failure, attempt };
}

export function providerAutoRetryEligibilityWithInterrupt<E, R>(input: {
  readonly projection: ProviderAutoRetryProjection;
  readonly runId: RunId;
  readonly nowMs: number;
  readonly readHasRunInterruptRequest: Effect.Effect<boolean, E, R>;
}): Effect.Effect<ProviderAutoRetryEligibility | null, E, R> {
  const { readHasRunInterruptRequest, ...decision } = input;
  return Effect.gen(function* () {
    // Keep the Stop index read behind every other eligibility check.
    if (providerAutoRetryEligibility({ ...decision, hasRunInterruptRequest: false }) === null)
      return null;
    const hasRunInterruptRequest = yield* readHasRunInterruptRequest;
    return providerAutoRetryEligibility({ ...decision, hasRunInterruptRequest });
  });
}

export function providerAutoRetryJitterRatio(randomValue: number): number {
  const clamped = Number.isFinite(randomValue) ? Math.min(1, Math.max(0, randomValue)) : 0.5;
  return (clamped * 2 - 1) * PROVIDER_AUTO_RETRY_JITTER;
}

export function providerAutoRetryBackoffMs(attempt: number, jitterRatio = 0): number {
  const index = Math.min(
    PROVIDER_AUTO_RETRY_MAX_ATTEMPTS - 1,
    Math.max(0, Math.floor(attempt) - 1),
  );
  const base = PROVIDER_AUTO_RETRY_BACKOFF_MS[index]!;
  const boundedJitter = Math.min(
    PROVIDER_AUTO_RETRY_JITTER,
    Math.max(-PROVIDER_AUTO_RETRY_JITTER, jitterRatio),
  );
  return Math.round(base * (1 + boundedJitter));
}

export function selectProviderAutoRetryDelay(input: {
  readonly nowMs: number;
  readonly attempt: number;
  readonly resetAt?: string | null | undefined;
  readonly jitterRatio?: number | undefined;
}): ProviderAutoRetryDelay {
  const backoffMs = providerAutoRetryBackoffMs(input.attempt, input.jitterRatio ?? 0);
  const resetAtMs = input.resetAt == null ? Number.NaN : Date.parse(input.resetAt);
  if (Number.isFinite(resetAtMs)) {
    return {
      retryAtMs: Math.min(
        Math.max(resetAtMs, input.nowMs),
        input.nowMs + PROVIDER_AUTO_RETRY_MAX_HINT_MS,
      ),
      source: "reset_at",
    };
  }
  return { retryAtMs: input.nowMs + backoffMs, source: "backoff" };
}

export function providerAutoRetryContinuationText(failureMessage: string): string {
  const description = providerAutoRetryFailureMessage(failureMessage) || "Provider turn failed.";
  return `Your previous turn stopped on a provider error (${description}), not on anything you did. Continue where you left off.`;
}

export function providerAutoRetryTime(retryAt: string): string {
  return DateTime.formatLocal(DateTime.makeUnsafe(retryAt), {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

export const PROVIDER_AUTO_RETRY_NOTICE_TITLE = "Retrying after provider error";

export function providerAutoRetryNotice(autoRetry: OrchestrationV2AutoRetry): string {
  const description =
    providerAutoRetryFailureMessage(autoRetry.failureMessage) || "Provider turn failed.";
  const sentence = /[.!?…]$/u.test(description) ? description : `${description}.`;
  return `Provider error: ${sentence} Retrying automatically at ${providerAutoRetryTime(autoRetry.retryAt)} (attempt ${autoRetry.attempt} of ${PROVIDER_AUTO_RETRY_MAX_ATTEMPTS}).`;
}

export function providerAutoRetryContinuationCommand(input: {
  readonly threadId: ThreadId;
  readonly autoRetry: OrchestrationV2AutoRetry | null | undefined;
}): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> | null {
  const autoRetry = input.autoRetry;
  if (autoRetry == null || autoRetry.attempt > PROVIDER_AUTO_RETRY_MAX_ATTEMPTS) return null;
  const identity = `${input.threadId}:${autoRetry.sourceRunId}:${autoRetry.attempt}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`auto-retry:${identity}`),
    messageId: MessageId.make(`auto-retry:${identity}`),
    threadId: input.threadId,
    autoRetryContinuationOfRunId: autoRetry.sourceRunId,
    text: providerAutoRetryContinuationText(autoRetry.failureMessage),
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
