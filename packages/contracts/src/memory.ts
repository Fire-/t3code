import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId, ThreadId } from "./baseSchemas.ts";

/** `F12` is fact number 12. Numbers are never reused. */
export const MemoryFactRef = Schema.String.check(Schema.isPattern(/^F[1-9]\d*$/));
export type MemoryFactRef = typeof MemoryFactRef.Type;

/** `N8+4` is the 4 timeline leaves from leaf 8 of the caller's project; `P3:N8+4` names a project. */
export const MemoryNodeRef = Schema.String.check(Schema.isPattern(/^(P[1-9]\d*:)?N\d+\+[1-9]\d*$/));
export type MemoryNodeRef = typeof MemoryNodeRef.Type;

export const MemoryFactScope = Schema.Literals(["global", "project"]);
export type MemoryFactScope = typeof MemoryFactScope.Type;

export const MemoryFactStatus = Schema.Literals(["active", "superseded", "archived"]);
export type MemoryFactStatus = typeof MemoryFactStatus.Type;

export const MemoryFact = Schema.Struct({
  id: MemoryFactRef,
  scope: MemoryFactScope,
  /** Null for a global fact. */
  projectId: Schema.NullOr(ProjectId),
  text: Schema.String,
  pinned: Schema.Boolean,
  status: MemoryFactStatus,
  supersededBy: Schema.NullOr(MemoryFactRef),
  archiveReason: Schema.NullOr(Schema.String),
  createdBy: Schema.Literals(["agent", "user"]),
  sourceThreadId: Schema.NullOr(ThreadId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type MemoryFact = typeof MemoryFact.Type;

export const MEMORY_FACT_MAX_BYTES = 180;
export const MEMORY_BLOCK_MAX_BYTES = 3_500;

export const MemoryFactsInput = Schema.Struct({});

export const MemoryFactsSnapshot = Schema.Struct({
  /** Every fact in every status, pinned first, then newest. */
  facts: Schema.Array(MemoryFact),
  /** Projects that no longer exist but still own facts. */
  removedProjects: Schema.Array(Schema.Struct({ projectId: ProjectId, title: Schema.String })),
});
export type MemoryFactsSnapshot = typeof MemoryFactsSnapshot.Type;

export const MemorySaveFactInput = Schema.Struct({
  /** Absent adds a fact. */
  id: Schema.optionalKey(MemoryFactRef),
  /** Null saves a global fact. */
  projectId: Schema.NullOr(ProjectId),
  text: Schema.String,
  pinned: Schema.Boolean,
  /** The user saw the warning that this looks like a password, token or key. */
  allowSecret: Schema.optionalKey(Schema.Boolean),
});
export type MemorySaveFactInput = typeof MemorySaveFactInput.Type;

export const MemorySetFactArchivedInput = Schema.Struct({
  id: MemoryFactRef,
  archived: Schema.Boolean,
});
export type MemorySetFactArchivedInput = typeof MemorySetFactArchivedInput.Type;

export const MemoryDeleteFactInput = Schema.Struct({
  id: MemoryFactRef,
  /** Also blanks it in the notes threads already hold. Those threads reload once. */
  removeFromOpenThreads: Schema.Boolean,
});
export type MemoryDeleteFactInput = typeof MemoryDeleteFactInput.Type;

export const MemoryPreviewInput = Schema.Struct({
  /** Null renders the note of a project with no facts of its own. */
  projectId: Schema.NullOr(ProjectId),
});
export type MemoryPreviewInput = typeof MemoryPreviewInput.Type;

export const MemoryPreview = Schema.Struct({
  /** Null when the note would be too large to send. */
  block: Schema.NullOr(Schema.String),
  /** Facts with a line in the block. Active facts missing here are found by search only. */
  factIds: Schema.Array(MemoryFactRef),
});
export type MemoryPreview = typeof MemoryPreview.Type;

export const MemoryTimelineEntry = Schema.Struct({
  /** Without a project number: the request names the project. */
  id: MemoryNodeRef,
  /** YYYY-MM-DD, in the environment's time zone. */
  firstDate: Schema.String,
  lastDate: Schema.String,
  /** Null while the summary is waiting to be written. */
  text: Schema.NullOr(Schema.String),
  /** It sums up two older entries, which `memory.listTimeline` returns for its id. */
  expandable: Schema.Boolean,
  /** The one thread an entry that sums up nothing else is about. */
  thread: Schema.NullOr(Schema.Struct({ threadId: ThreadId, title: Schema.String })),
});
export type MemoryTimelineEntry = typeof MemoryTimelineEntry.Type;

export const MemoryListTimelineInput = Schema.Struct({
  projectId: ProjectId,
  /** Lists what this entry sums up. Absent lists the few entries that cover the whole timeline. */
  node: Schema.optionalKey(MemoryNodeRef),
});
export type MemoryListTimelineInput = typeof MemoryListTimelineInput.Type;

export const MemoryTimeline = Schema.Struct({
  /** Oldest first, without deleted ones. */
  entries: Schema.Array(MemoryTimelineEntry),
});
export type MemoryTimeline = typeof MemoryTimeline.Type;

export const MemoryDeleteTimelineInput = Schema.Struct({
  projectId: ProjectId,
  /** One thread's entry. Absent clears the project's whole timeline. */
  node: Schema.optionalKey(MemoryNodeRef),
});
export type MemoryDeleteTimelineInput = typeof MemoryDeleteTimelineInput.Type;

/** Carries no fact text or id: errors reach logs and traces. */
export class MemoryRequestError extends Schema.TaggedError<MemoryRequestError>()(
  "MemoryRequestError",
  {
    reason: Schema.Literals([
      "unavailable",
      "not-found",
      "size",
      "secret",
      "duplicate",
      "inactive",
      "failed",
    ]),
    message: Schema.String,
  },
) {}
