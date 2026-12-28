import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  droidLogPath,
  droidLongRateLimitWait,
  latestDroidRateLimitWait,
  readDroidLogTail,
} from "./retryWaits.ts";

const SESSION = "2b97ba1a-7682-499f-ac84-9de12abcb023";
const OTHER = "73d2717c-4e9d-47e4-9bf4-b1ed37f8e210";

/** A line as Droid 1.31 writes it, tags trimmed to the ones that matter. */
const waitLine = (
  at: string,
  delay: number,
  options: { readonly sessionId?: string; readonly statusCode?: number } = {},
) =>
  `[${at}] INFO: [LLM] Retry wait scheduled | Context: ${JSON.stringify({
    attempt: 1,
    modelId: "custom",
    assistantMessageId: "oneshot-assistant-1796992349129",
    delay,
    failureReason: "throttling",
    statusCode: options.statusCode ?? 429,
    tags: {
      clientType: "cli",
      version: "1.31.0",
      sessionId: options.sessionId ?? SESSION,
      inputFormat: "stream-jsonrpc",
    },
  })}`;

const noise = (at: string, sessionId = SESSION) =>
  `[${at}] INFO: [LLM] sendMessage | Context: {"length":2,"modelId":"rl-b","tags":{"sessionId":"${sessionId}"}}`;

const MS_0043 = Date.parse("2026-12-11T00:43:00.000Z");

describe("latestDroidRateLimitWait", () => {
  it("reads the session's newest 429 wait", () => {
    const log = [
      waitLine("2026-12-11T00:40:00.000Z", 5_000),
      noise("2026-12-11T00:42:59.000Z"),
      waitLine("2026-12-11T00:43:00.000Z", 11_400_331),
      noise("2026-12-11T00:43:00.050Z"),
      waitLine("2026-12-11T00:43:01.000Z", 60_000, { sessionId: OTHER }),
      "",
    ].join("\n");
    expect(latestDroidRateLimitWait(log, SESSION)).toEqual({
      scheduledAtMs: MS_0043,
      delayMs: 11_400_331,
      retryAtMs: MS_0043 + 11_400_331,
    });
  });

  it("ignores another session's waits", () => {
    expect(
      latestDroidRateLimitWait(
        waitLine("2026-12-11T00:43:00.000Z", 11_400_331, { sessionId: OTHER }),
        SESSION,
      ),
    ).toBeUndefined();
  });

  it("finds none when the session's newest wait is for another status", () => {
    const log = [
      waitLine("2026-12-11T00:43:00.000Z", 11_400_331),
      waitLine("2026-12-11T00:43:10.000Z", 8_000, { statusCode: 529 }),
    ].join("\n");
    expect(latestDroidRateLimitWait(log, SESSION)).toBeUndefined();
  });

  it.each([
    [
      "an unparsable context",
      `[2026-12-11T00:43:00.000Z] INFO: [LLM] Retry wait scheduled | Context: {"delay":11400331,"tags":{"sessionId":"${SESSION}"`,
    ],
    ["a bad timestamp", waitLine("not-a-time", 11_400_331)],
    ["no delay", waitLine("2026-12-11T00:43:00.000Z", Number.NaN)],
    ["a zero delay", waitLine("2026-12-11T00:43:00.000Z", 0)],
  ])("finds none when the session's newest wait line has %s", (_name, line) => {
    const log = [waitLine("2026-12-11T00:40:00.000Z", 11_400_331), line].join("\n");
    expect(latestDroidRateLimitWait(log, SESSION)).toBeUndefined();
  });

  it("finds none in a log without retry waits", () => {
    expect(latestDroidRateLimitWait(noise("2026-12-11T00:43:00.000Z"), SESSION)).toBeUndefined();
    expect(latestDroidRateLimitWait("", SESSION)).toBeUndefined();
  });
});

describe("droidLongRateLimitWait", () => {
  const log = waitLine("2026-12-11T00:43:00.000Z", 11_400_331);
  const options = {
    nowMs: MS_0043 + 120_000,
    notBeforeMs: MS_0043 - 1_000,
    minRemainingMs: 300_000,
  };

  it("keeps a wait with more than the minimum left", () => {
    expect(droidLongRateLimitWait(log, SESSION, options)?.retryAtMs).toBe(MS_0043 + 11_400_331);
  });

  it("drops a wait that is past or nearly over", () => {
    expect(
      droidLongRateLimitWait(log, SESSION, { ...options, nowMs: MS_0043 + 11_400_331 + 1 }),
    ).toBeUndefined();
    expect(
      droidLongRateLimitWait(log, SESSION, { ...options, nowMs: MS_0043 + 11_400_331 - 300_000 }),
    ).toBeUndefined();
  });

  it("drops a short wait", () => {
    expect(
      droidLongRateLimitWait(waitLine("2026-12-11T00:43:00.000Z", 30_000), SESSION, options),
    ).toBeUndefined();
  });

  it("drops a wait scheduled before the turn began", () => {
    expect(
      droidLongRateLimitWait(log, SESSION, { ...options, notBeforeMs: MS_0043 + 1 }),
    ).toBeUndefined();
  });
});

describe("readDroidLogTail", () => {
  it.effect(
    "reads the end of the log from its first whole line, and nothing when it is missing",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-droid-log-" });
        const logPath = droidLogPath(path, home);
        assert.isUndefined(yield* readDroidLogTail(fileSystem, logPath));

        yield* fileSystem.makeDirectory(path.dirname(logPath), { recursive: true });
        const lines = ["first line", "second line", "third line", ""].join("\n");
        yield* fileSystem.writeFileString(logPath, lines);
        assert.strictEqual(yield* readDroidLogTail(fileSystem, logPath), lines);
        // "third line\n" is 11 bytes; a 12-byte window starts inside "second line".
        assert.strictEqual(yield* readDroidLogTail(fileSystem, logPath, 12), "third line\n");
        assert.strictEqual(yield* readDroidLogTail(fileSystem, logPath, 11), "third line\n");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
