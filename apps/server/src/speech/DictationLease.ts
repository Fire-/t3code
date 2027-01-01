import type { EnvironmentDictationHeartbeat } from "@t3tools/contracts/speech";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as ServerConfig from "../config.ts";

// Clients send a heartbeat every 15 seconds, so three missed ones mean the client is gone.
const HEARTBEAT_TTL_MS = 45_000;

const Lease = Schema.Struct({
  recordingId: Schema.String,
  startedAt: Schema.Int,
  updatedAt: Schema.Int,
});
type Lease = typeof Lease.Type;
const encodeLease = Schema.encodeEffect(Schema.fromJsonString(Lease));

/**
 * Tells processes that restart this server that a client is recording. Audio stays on the client
 * until a recording ends, so `speech/dictation-lease.json` in the state directory is the only sign.
 */
export class DictationLease extends Context.Service<
  DictationLease,
  {
    readonly heartbeat: (input: EnvironmentDictationHeartbeat) => Effect.Effect<void>;
  }
>()("t3/speech/DictationLease") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const filePath = path.join(config.stateDir, "speech", "dictation-lease.json");
  const recordings = yield* SynchronizedRef.make<ReadonlyMap<string, Lease>>(new Map());

  const save = Effect.fn("DictationLease.save")(
    function* (lease: Lease | undefined) {
      if (lease === undefined) return yield* fs.remove(filePath, { force: true });
      yield* writeFileStringAtomically({ filePath, contents: yield* encodeLease(lease) }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
    },
    // A recording must not fail because its lease could not be saved.
    Effect.catch((cause) => Effect.logWarning("Could not save the dictation lease", { cause })),
  );

  const heartbeat = Effect.fn("DictationLease.heartbeat")(function* (
    input: EnvironmentDictationHeartbeat,
  ) {
    yield* SynchronizedRef.updateEffect(
      recordings,
      Effect.fnUntraced(function* (current) {
        const now = (yield* DateTime.now).epochMilliseconds;
        const next = new Map(
          [...current].filter(([, lease]) => now - lease.updatedAt < HEARTBEAT_TTL_MS),
        );
        const { recordingId } = input;
        if (input.recording) {
          const startedAt = next.get(recordingId)?.startedAt ?? now;
          next.set(recordingId, { recordingId, startedAt, updatedAt: now });
        } else next.delete(recordingId);
        // Readers cap a lease's age, so the newest recording is the one that holds longest.
        let newest: Lease | undefined;
        for (const lease of next.values())
          if (newest === undefined || lease.startedAt > newest.startedAt) newest = lease;
        yield* save(newest);
        return next;
      }),
    );
  });

  return DictationLease.of({ heartbeat });
});

export const layer = Layer.effect(DictationLease, make);
