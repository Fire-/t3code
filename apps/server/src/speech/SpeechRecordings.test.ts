import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SpeechRecordings from "./SpeechRecordings.ts";

const details: SpeechRecordings.SpeechRecordingDetails = {
  kind: "stream",
  modelId: "fixture/model",
  language: "en",
  stages: { streamed: "ah that works", transcript: "Ah, that works." },
  options: { speechRemoveFillerWords: false },
};

const cleanup: SpeechRecordings.SpeechCleanupDetails = {
  transcript: "ah that works",
  draft: null,
  output: "Ah, that works.",
  instructions: "default",
  prompt: "Clean this.\n\n<transcript>\nah that works\n</transcript>",
  model: "custom/transcriber",
};

const layerWith = (speechKeepRecordings: boolean) =>
  SpeechRecordings.layer.pipe(
    Layer.provideMerge(ServerSettings.layerTest({ speechKeepRecordings })),
    Layer.provideMerge(ServerConfig.layerTest("/tmp", { prefix: "speech-recordings-" })),
    Layer.provideMerge(NodeServices.layer),
  );

const listRecordings = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(config.stateDir, "speech", "recordings");
  if (!(yield* fs.exists(directory))) return { directory, names: [] as string[] };
  return { directory, names: (yield* fs.readDirectory(directory)).toSorted() };
});

it.effect("keeps nothing while the setting is off", () =>
  Effect.gen(function* () {
    const recordings = yield* SpeechRecordings.SpeechRecordings;
    yield* recordings.keepRecording(new Float32Array(1600), details);
    yield* recordings.keepCleanup(cleanup);
    expect((yield* listRecordings).names).toEqual([]);
  }).pipe(Effect.provide(layerWith(false))),
);

it.effect("keeps the audio, every transcript step and cleanup, and prunes only old audio", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-17T12:00:00.000Z"));
    const recordings = yield* SpeechRecordings.SpeechRecordings;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { directory } = yield* listRecordings;
    yield* fs.makeDirectory(directory, { recursive: true });
    const staleAudio = "2026-12-03T11-59-59-999Z-0123abcd.wav";
    const staleTranscript = "2026-12-03T11-59-59-999Z-0123abcd.json";
    const staleCleanup = "2026-12-03T11-59-59-999Z-0123abce-cleanup.json";
    const recentAudio = "2026-12-03T12-00-00-001Z-0123abcf.wav";
    const unrelated = "notes.txt";
    for (const name of [staleAudio, staleTranscript, staleCleanup, recentAudio, unrelated]) {
      yield* fs.writeFileString(path.join(directory, name), "");
    }

    yield* recordings.keepRecording(new Float32Array(16_000), details);
    yield* recordings.keepCleanup(cleanup);

    const { names } = yield* listRecordings;
    expect(names).not.toContain(staleAudio);
    expect(names).toEqual(
      expect.arrayContaining([staleTranscript, staleCleanup, recentAudio, unrelated]),
    );
    const kept = names.filter((name) => name.startsWith("2026-12-17"));
    const wav = kept.find((name) => name.endsWith(".wav"))!;
    const json = wav.replace(/\.wav$/, ".json");
    expect(kept).toContain(json);
    expect(kept.filter((name) => name.endsWith("-cleanup.json"))).toHaveLength(1);
    expect((yield* fs.readFile(path.join(directory, wav))).byteLength).toBe(44 + 32_000);
    const entry = JSON.parse(yield* fs.readFileString(path.join(directory, json)));
    expect(entry).toMatchObject({ durationMs: 1000, stages: details.stages, kind: "stream" });
    const cleanupName = kept.find((name) => name.endsWith("-cleanup.json"))!;
    const cleanupEntry = JSON.parse(yield* fs.readFileString(path.join(directory, cleanupName)));
    expect(cleanupEntry).toMatchObject({ prompt: cleanup.prompt, output: cleanup.output });
  }).pipe(Effect.provide(layerWith(true))),
);
