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
