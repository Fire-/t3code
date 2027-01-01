import type { OrchestrationV2AppThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const fileName = "thread-associations.json";
const Entry = Schema.Struct({
  supervisor: Schema.optional(Schema.Struct({ threadId: ThreadId })),
});
const decodeEntry = Schema.decodeUnknownOption(Entry);
const decodeFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

/**
 * The thread that delegated this one, whose wakes and answers its pending requests get. A fork's
 * source thread is not one. Only a thread without one is woken about through its supervisor.
 */
export const delegatingParentOf = (thread: {
  readonly lineage: Pick<
    OrchestrationV2AppThreadLineage,
    "parentThreadId" | "relationshipToParent"
  >;
}) => (thread.lineage.relationshipToParent === "subagent" ? thread.lineage.parentThreadId : null);

/**
 * Supervisors from the file an earlier version kept them in. The file is only read, so a server
 * rolled back to that version still finds the links it wrote.
 */
export const storedSupervisors = Effect.fn("ThreadAssociations.storedSupervisors")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(stateDir, fileName);
  const entries = yield* fs.readFileString(filePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed("{}"),
    ),
    Effect.flatMap(decodeFile),
    Effect.catch((error) =>
      Effect.logWarning("Ignoring an unreadable thread associations file", {
        filePath,
        error: error.message,
      }).pipe(Effect.as({})),
    ),
  );
  return Object.entries(entries).flatMap(([threadId, entry]) => {
    const supervisor = Option.getOrUndefined(decodeEntry(entry))?.supervisor;
    return supervisor === undefined
      ? []
      : [{ threadId: ThreadId.make(threadId), supervisorThreadId: supervisor.threadId }];
  });
});
