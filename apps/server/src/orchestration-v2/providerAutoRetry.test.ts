import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  PROVIDER_AUTO_RETRY_MAX_ATTEMPTS,
  type OrchestrationV2AutoRetry,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import {
  PROVIDER_AUTO_RETRY_BACKOFF_MS,
  PROVIDER_AUTO_RETRY_JITTER,
  PROVIDER_AUTO_RETRY_MAX_HINT_MS,
  providerAutoRetryAttemptForRun,
  providerAutoRetryBackoffMs,
  providerAutoRetryContinuationCommand,
  providerAutoRetryContinuationText,
  providerAutoRetryFailureMessage,
  providerAutoRetryJitterRatio,
  providerAutoRetryNotice,
  providerAutoRetryTime,
  selectProviderAutoRetryDelay,
} from "./providerAutoRetry.ts";

const nowMs = Date.parse("2026-10-19T12:00:00.000Z");
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

describe("provider auto retry timing", () => {
  it("uses one, three, and ten minute backoffs and caps the chain at three attempts", () => {
    assert.deepEqual(PROVIDER_AUTO_RETRY_BACKOFF_MS, [60_000, 180_000, 600_000]);
    assert.equal(PROVIDER_AUTO_RETRY_MAX_ATTEMPTS, 3);
    assert.equal(providerAutoRetryAttemptForRun({}), 1);
    assert.equal(providerAutoRetryAttemptForRun({ autoRetryAttempt: 1 }), 2);
    assert.equal(providerAutoRetryAttemptForRun({ autoRetryAttempt: 2 }), 3);
    assert.equal(providerAutoRetryAttemptForRun({ autoRetryAttempt: 3 }), null);
    assert.equal(providerAutoRetryAttemptForRun({ autoRetryAttempt: 4 }), null);
  });

  it("applies ten percent jitter around each fixed backoff", () => {
    assert.equal(PROVIDER_AUTO_RETRY_JITTER, 0.1);
    assert.equal(providerAutoRetryJitterRatio(0), -0.1);
    assert.equal(providerAutoRetryJitterRatio(0.5), 0);
    assert.equal(providerAutoRetryJitterRatio(1), 0.1);
    assert.equal(providerAutoRetryBackoffMs(1, -0.1), 54_000);
    assert.equal(providerAutoRetryBackoffMs(1, 0.1), 66_000);
    assert.equal(providerAutoRetryBackoffMs(2, -0.1), 162_000);
    assert.equal(providerAutoRetryBackoffMs(2, 0.1), 198_000);
    assert.equal(providerAutoRetryBackoffMs(3, -0.1), 540_000);
    assert.equal(providerAutoRetryBackoffMs(3, 0.1), 660_000);
    assert.equal(providerAutoRetryBackoffMs(3, 0.1), PROVIDER_AUTO_RETRY_BACKOFF_MS[2]! * 1.1);
  });

  it("prefers failure.resetAt and caps it at six hours", () => {
    assert.deepEqual(
      selectProviderAutoRetryDelay({
        nowMs,
        attempt: 1,
        resetAt: iso(nowMs + 20 * 60_000),
        jitterRatio: 0.1,
      }),
      { retryAtMs: nowMs + 20 * 60_000, source: "reset_at" },
    );
    assert.deepEqual(
      selectProviderAutoRetryDelay({
        nowMs,
        attempt: 1,
        resetAt: iso(nowMs + 48 * 60 * 60_000),
        jitterRatio: 0.1,
      }),
      { retryAtMs: nowMs + PROVIDER_AUTO_RETRY_MAX_HINT_MS, source: "reset_at" },
    );
  });

  it("falls back to the fixed backoff without a reset", () => {
    assert.deepEqual(selectProviderAutoRetryDelay({ nowMs, attempt: 1, jitterRatio: 0.1 }), {
      retryAtMs: nowMs + 66_000,
      source: "backoff",
    });
  });
});

describe("provider auto retry copy and command", () => {
  it("writes a short continuation prompt and a 24-hour local retry notice", () => {
    const message = providerAutoRetryFailureMessage("  Provider   overloaded\nright now  ");
    assert.equal(message, "Provider overloaded right now");
    assert.equal(
      providerAutoRetryContinuationText(message),
      "Your previous turn stopped on a provider error (Provider overloaded right now), not on anything you did. Continue where you left off.",
    );
    const retryAt = "2026-01-01T15:05:00.000Z";
    const retryTime = providerAutoRetryTime(retryAt);
    assert.match(retryTime, /^(?:[01]\d|2[0-3]):[0-5]\d$/);
    assert.notInclude(retryTime, "M");
    const autoRetry: OrchestrationV2AutoRetry = {
      sourceRunId: RunId.make("run:source"),
      attempt: 1,
      retryAt,
      failureMessage: message,
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    };
    assert.equal(
      providerAutoRetryNotice(autoRetry),
      `Provider error: Provider overloaded right now. Retrying automatically at ${retryTime} (attempt 1 of 3).`,
    );
    assert.equal(
      providerAutoRetryNotice({ ...autoRetry, failureMessage: `${message}.` }),
      providerAutoRetryNotice(autoRetry),
    );
  });

  it("builds a deterministic continuation command and stops after the last attempt", () => {
    const autoRetry: OrchestrationV2AutoRetry = {
      sourceRunId: RunId.make("run:source"),
      attempt: 2,
      retryAt: iso(nowMs + 180_000),
      failureMessage: "Provider overloaded right now",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    };
    const command = providerAutoRetryContinuationCommand({
      threadId: ThreadId.make("thread:auto-retry"),
      autoRetry,
    });
    assert.equal(command?.commandId, CommandId.make("auto-retry:thread:auto-retry:run:source:2"));
    assert.equal(command?.messageId, MessageId.make("auto-retry:thread:auto-retry:run:source:2"));
    assert.equal(command?.autoRetryContinuationOfRunId, autoRetry.sourceRunId);
    assert.equal(
      command?.text,
      "Your previous turn stopped on a provider error (Provider overloaded right now), not on anything you did. Continue where you left off.",
    );
    assert.isNull(
      providerAutoRetryContinuationCommand({
        threadId: ThreadId.make("thread:auto-retry"),
        autoRetry: { ...autoRetry, attempt: 4 },
      }),
    );
  });
});
