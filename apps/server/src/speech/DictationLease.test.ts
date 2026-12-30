import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as DictationLease from "./DictationLease.ts";

const layer = DictationLease.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-dictation-lease-" })),
  Layer.provideMerge(NodeServices.layer),
);

const readLease = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const file = path.join(stateDir, "speech", "dictation-lease.json");
  return (yield* fs.exists(file)) ? JSON.parse(yield* fs.readFileString(file)) : null;
});

it.effect("keeps a lease from the first heartbeat until the recording ends", () =>
  Effect.gen(function* () {
    const lease = yield* DictationLease.DictationLease;
    yield* TestClock.setTime(1_000_000);
    yield* lease.heartbeat({ recordingId: "a", recording: true });
    yield* TestClock.adjust("15 seconds");
    yield* lease.heartbeat({ recordingId: "a", recording: true });
    assert.deepEqual(yield* readLease, {
      recordingId: "a",
      startedAt: 1_000_000,
      updatedAt: 1_015_000,
    });
    yield* lease.heartbeat({ recordingId: "a", recording: false });
    assert.isNull(yield* readLease);
  }).pipe(Effect.provide(layer)),
);

it.effect("holds the newest of several recordings and forgets clients that went silent", () =>
  Effect.gen(function* () {
    const lease = yield* DictationLease.DictationLease;
    yield* TestClock.setTime(1_000_000);
    yield* lease.heartbeat({ recordingId: "silent", recording: true });
    yield* TestClock.adjust("40 seconds");
    yield* lease.heartbeat({ recordingId: "long", recording: true });
    yield* TestClock.adjust("10 seconds");
    yield* lease.heartbeat({ recordingId: "short", recording: true });
    yield* lease.heartbeat({ recordingId: "long", recording: true });
    assert.strictEqual((yield* readLease).recordingId, "short");
    yield* lease.heartbeat({ recordingId: "short", recording: false });
    assert.deepEqual(yield* readLease, {
      recordingId: "long",
      startedAt: 1_040_000,
      updatedAt: 1_050_000,
    });
    yield* lease.heartbeat({ recordingId: "long", recording: false });
    assert.isNull(yield* readLease);
  }).pipe(Effect.provide(layer)),
);
