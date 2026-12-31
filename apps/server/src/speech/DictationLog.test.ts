import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import type { DictationUsageInput } from "@t3tools/contracts/dictation";
import { UsageDay } from "@t3tools/contracts/usage";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as DictationLog from "./DictationLog.ts";

const config = ServerConfig.layerTest(process.cwd(), { prefix: "t3-dictation-log-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const pacific = (sinceDay: string, untilDay: string): DictationUsageInput => ({
  sinceDay: UsageDay.make(sinceDay),
  untilDay: UsageDay.make(untilDay),
  timeZone: "America/Los_Angeles",
});

const entry = (time: string, model: string, cleanupModel: string | null) => ({
  time,
  audioMs: 1_000,
  words: 2,
  model,
  kind: "stream",
  language: "en",
  cleanupModel,
  cleanupResult: null,
});

const paths = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const speech = path.join(stateDir, "speech");
  return {
    log: path.join(speech, "dictation-log.jsonl"),
    recordings: path.join(speech, "recordings"),
  };
});

/** A fresh log service over the current state directory, as a server start builds it. */
const startLog = Layer.build(DictationLog.layer).pipe(
  Effect.flatMap((context) => Effect.provide(DictationLog.DictationLog, context)),
);

// Reading waits for the writes queued before it.
const logLines = (log: DictationLog.DictationLogShape) =>
  Effect.gen(function* () {
    yield* log.usage(pacific("2000-01-01", "2100-01-01"));
    const fs = yield* FileSystem.FileSystem;
    const content = yield* fs.readFileString((yield* paths).log);
    return content.split("\n").filter(Boolean);
  });

const transcription = {
  transcript: "send the secret plan",
  audioMs: 2_500,
  model: "handy-computer/parakeet-unified-en-0.6b-gguf",
  kind: "stream",
  language: "en",
} as const;

describe("DictationLog", () => {
  it.effect("logs counts and never the text, audio or vocabulary", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-20T10:00:00.000Z"));
      const log = yield* startLog;
      // Held in a variable so the extra fields type-check: the log must drop them.
      const withContent = {
        ...transcription,
        audio: "AAAA",
        draft: "my draft",
        prompt: "clean this",
        vocabulary: ["Zanzibar"],
      };
      yield* log
        .transcribed(withContent)
        .pipe(Effect.provideService(DictationLog.DictationSource, "web"));
      const lines = yield* logLines(log);
      expect(lines.map((line) => JSON.parse(line))).toEqual([
        {
          time: "2026-12-20T10:00:00.000Z",
          audioMs: 2_500,
          words: 4,
          model: transcription.model,
          kind: "stream",
          language: "en",
          cleanupModel: null,
          cleanupResult: "skipped",
          source: "web",
        },
      ]);
      expect(lines.join()).not.toMatch(/secret|AAAA|draft|clean this|Zanzibar/);
      const fs = yield* FileSystem.FileSystem;
      expect((yield* fs.stat((yield* paths).log)).mode & 0o777).toBe(0o600);
    }).pipe(Effect.provide(config)),
  );

  it.effect("records how cleanup ended as the same dictation", () =>
    Effect.gen(function* () {
      const log = yield* startLog;
      const model = Effect.succeed("claude/haiku");
      const dictate = (transcript: string, at: number) =>
        TestClock.setTime(at).pipe(
          Effect.andThen(log.transcribed({ ...transcription, transcript })),
        );
      yield* dictate("um one two", 1_000);
      yield* log.trackCleanup("um one two", model, Effect.succeed({ text: "One, two, three." }));
      yield* dictate("kept", 2_000);
      yield* log.trackCleanup("kept", model, Effect.succeed({ text: "kept" }));
      yield* dictate("broken", 3_000);
      yield* Effect.exit(log.trackCleanup("broken", model, Effect.fail("no provider")));
      yield* dictate("impatient", 4_000);
      yield* Effect.exit(log.trackCleanup("impatient", model, Effect.interrupt));

      const usage = yield* log.usage(pacific("1969-12-31", "1969-12-31"));
      expect(usage.buckets).toEqual([
        expect.objectContaining({ cleanupModel: "claude/haiku", dictations: 4, words: 6 }),
      ]);
      const results = new Map(
        (yield* logLines(log)).map((line) => {
          const logged = JSON.parse(line) as DictationLog.DictationLogEntry;
          return [logged.time, logged.cleanupResult];
        }),
      );
      expect([...results.values()]).toEqual(["cleaned", "kept raw", "failed", "skipped"]);
    }).pipe(Effect.provide(config)),
  );

  it.effect("imports kept recordings once, reading only counts and model ids", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { recordings } = yield* paths;
      yield* fs.makeDirectory(recordings, { recursive: true });
      const keep = (name: string, value: object) =>
        fs.writeFileString(path.join(recordings, name), JSON.stringify(value));
      const recording = (createdAt: string) => ({
        createdAt,
        durationMs: 4_000,
        kind: "batch",
        modelId: "parakeet",
        language: "en",
        stages: { recognized: "um private words here", transcript: "private words here" },
        options: { speechHints: ["Zanzibar"] },
      });
      yield* keep("2026-12-18T03-00-00-000Z-00000001.json", recording("2026-12-18T03:00:00.000Z"));
      yield* keep("2026-12-18T03-00-01-000Z-00000002-cleanup.json", {
        createdAt: "2026-12-18T03:00:01.000Z",
        model: "claude/haiku",
        transcript: "private words here",
        draft: "private draft",
      });
      yield* keep("2026-12-18T04-00-00-000Z-00000003.json", recording("2026-12-18T04:00:00.000Z"));
      yield* fs.writeFileString(path.join(recordings, "2026-12-18T05-00-00-000Z-4.json"), "{");

      const lines = yield* logLines(yield* startLog);
      const imported = {
        audioMs: 4_000,
        words: 3,
        model: "parakeet",
        kind: "batch",
        language: "en",
        cleanupResult: null,
      };
      expect(lines.map((line) => JSON.parse(line))).toEqual([
        { ...imported, time: "2026-12-18T03:00:00.000Z", cleanupModel: "claude/haiku" },
        { ...imported, time: "2026-12-18T04:00:00.000Z", cleanupModel: null },
      ]);
      expect(lines.join()).not.toMatch(/private|Zanzibar/);
      expect(yield* logLines(yield* startLog)).toEqual(lines);
    }).pipe(Effect.provide(config)),
  );

  it.effect("starts an empty log when nothing was kept, and imports nothing later", () =>
    Effect.gen(function* () {
      expect(yield* logLines(yield* startLog)).toEqual([]);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { recordings } = yield* paths;
      // Recordings made after the log began are already in it.
      yield* fs.makeDirectory(recordings, { recursive: true });
      yield* fs.writeFileString(
        path.join(recordings, "a.json"),
        JSON.stringify({
          createdAt: "2026-12-18T03:00:00.000Z",
          durationMs: 1,
          kind: "batch",
          modelId: "parakeet",
          language: "en",
          stages: {},
        }),
      );
      expect(yield* logLines(yield* startLog)).toEqual([]);
    }).pipe(Effect.provide(config)),
  );

  it("splits days at the viewer's midnight, across the change to summer time", () => {
    const buckets = DictationLog.aggregateDictations(
      [
        // 23:59 on Dec 20 and 00:00 on Dec 21 Pacific.
        entry("2026-12-21T07:59:00.000Z", "parakeet", null),
        entry("2026-12-21T08:00:00.000Z", "parakeet", null),
        entry("2026-12-21T08:30:00.000Z", "qwen", "claude/haiku"),
        entry("2026-12-21T09:00:00.000Z", "parakeet", null),
        // After the March change Pacific midnight is 07:00 UTC.
        entry("2027-03-20T06:59:00.000Z", "parakeet", null),
        entry("2027-03-20T07:00:00.000Z", "parakeet", null),
      ],
      pacific("2026-12-20", "2027-03-20"),
    );
    expect(
      buckets.map(({ day, model, cleanupModel, dictations }) => [
        day,
        model,
        cleanupModel,
        dictations,
      ]),
    ).toEqual([
      ["2026-12-20", "parakeet", null, 1],
      ["2026-12-21", "parakeet", null, 2],
      ["2026-12-21", "qwen", "claude/haiku", 1],
      ["2027-03-19", "parakeet", null, 1],
      ["2027-03-20", "parakeet", null, 1],
    ]);
  });

  it("groups the past day into hours from the window's start", () => {
    const buckets = DictationLog.aggregateDictations(
      [
        entry("2026-12-21T08:14:00.000Z", "parakeet", null),
        entry("2026-12-21T08:16:00.000Z", "parakeet", null),
        entry("2026-12-21T09:14:00.000Z", "parakeet", null),
        entry("2026-12-22T08:15:00.000Z", "parakeet", null),
      ],
      {
        ...pacific("2026-12-21", "2026-12-22"),
        resolution: "hour",
        sinceTime: "2026-12-21T08:15:00.000Z",
        untilTime: "2026-12-22T08:15:00.000Z",
      },
    );
    expect(buckets.map(({ hourStart, dictations }) => [hourStart, dictations])).toEqual([
      ["2026-12-21T08:15:00.000Z", 2],
    ]);
  });

  it("reads an M4A upload's length from its movie header", () => {
    const box = (type: string, body: Uint8Array) => {
      const out = new Uint8Array(8 + body.length);
      new DataView(out.buffer).setUint32(0, out.length);
      out.set(Buffer.from(type, "latin1"), 4);
      out.set(body, 8);
      return out;
    };
    const header = new Uint8Array(100);
    new DataView(header.buffer).setUint32(12, 600);
    new DataView(header.buffer).setUint32(16, 1_500);
    const file = Buffer.concat([
      box("ftyp", new Uint8Array(4)),
      box("mdat", new Uint8Array(32)),
      box("moov", box("mvhd", header)),
    ]);
    expect(DictationLog.m4aDurationMs(file)).toBe(2_500);
    expect(DictationLog.m4aDurationMs(new Uint8Array(40))).toBe(0);
  });
});
