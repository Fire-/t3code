import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { watchDirectoryEntry } from "../watchDirectoryReplacements.ts";
import * as WatchWorker from "./WatchWorker.ts";

const layerOn = (platform: NodeJS.Platform) =>
  WatchWorker.layer.pipe(
    Layer.provideMerge(NodeServices.layer),
    Layer.provide(Layer.succeed(HostProcess.Platform, platform)),
  );
const layer = layerOn("win32");

it.live("keeps macOS watches off the server's thread", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-watch-worker-" });
    // Lists only the calling thread's handles.
    const ownWatches = () =>
      process.getActiveResourcesInfo().filter((type) => type === "FSEventWrap").length;
    const before = ownWatches();
    const ready = yield* Deferred.make<void>();
    const watching = yield* fs
      .watch(root, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) })
      .pipe(Stream.runDrain, Effect.forkChild);
    yield* Deferred.await(ready);
    expect(ownWatches()).toBe(before);
    yield* Fiber.interrupt(watching);

    // Settings, keybindings and provider homes watch through the directory backend instead.
    const entry = path.join(root, "entry");
    const entryReady = yield* Deferred.make<void>();
    const created = yield* watchDirectoryEntry(entry, entryReady).pipe(
      Stream.runHead,
      Effect.forkChild,
    );
    yield* Deferred.await(entryReady);
    expect(ownWatches()).toBe(before);
    yield* fs.makeDirectory(entry);
    expect((yield* Fiber.join(created))._tag).toBe("Some");
  }).pipe(Effect.provide(layerOn("darwin"))),
);

it.live("reports a file's creation, update and removal in a folder that can then be deleted", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-watch-worker-" });
    const folder = path.join(root, "folder");
    const file = path.join(folder, "settings.json");
    yield* fs.makeDirectory(folder);
    const next = (
      tags: ReadonlyArray<string>,
      change: Effect.Effect<void, PlatformError.PlatformError>,
    ) =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const seen = yield* fs
          .watch(folder, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) })
          .pipe(
            Stream.filter((event) => tags.includes(event._tag) && event.path === "settings.json"),
            Stream.runHead,
            Effect.forkChild,
          );
        yield* Deferred.await(ready);
        yield* change;
        return yield* Fiber.join(seen);
      });

    expect((yield* next(["Create"], fs.writeFileString(file, "{}")))._tag).toBe("Some");
    // macOS reports a write to a new file as a rename, which reads as another creation.
    const rewriteTags =
      HostProcess.Platform.defaultValue() === "darwin" ? ["Update", "Create"] : ["Update"];
    const rewritten = yield* next(rewriteTags, fs.writeFileString(file, '{"a":1}'));
    expect(rewritten._tag).toBe("Some");
    expect((yield* next(["Remove"], fs.remove(file)))._tag).toBe("Some");
    yield* fs.remove(folder);
    expect(yield* fs.exists(folder)).toBe(false);
  }).pipe(Effect.provide(layer)),
);

it.live("finishes watches that are closed together", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-watch-worker-" });
    const watching = yield* Effect.forEach([1, 2, 3], () =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        // Detached, so a close that never finishes fails the test instead of holding it open.
        const fiber = yield* fs
          .watch(root, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) })
          .pipe(Stream.runDrain, Effect.forkDetach);
        yield* Deferred.await(ready);
        return fiber;
      }),
    );
    const closed = yield* Fiber.interruptAll(watching).pipe(Effect.timeoutOption("3 seconds"));
    expect(closed._tag).toBe("Some");
  }).pipe(Effect.provide(layer)),
);
