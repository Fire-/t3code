import type { MemoryFact, MemoryFactRef } from "@t3tools/contracts/memory";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { groupMemoryFacts } from "./memoryFacts.ts";

const here = ProjectId.make("here");
const other = ProjectId.make("other");
const gone = ProjectId.make("gone");

const fact = (no: number, projectId: ProjectId | null, patch: Partial<MemoryFact> = {}) =>
  ({
    id: `F${no}` as MemoryFactRef,
    scope: projectId === null ? "global" : "project",
    projectId,
    text: `Fact number ${no}`,
    pinned: false,
    status: "active",
    supersededBy: null,
    archiveReason: null,
    createdBy: "agent",
    sourceThreadId: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...patch,
  }) satisfies MemoryFact;

const snapshot = {
  facts: [
    fact(1, null, { text: "Prefers short replies" }),
    fact(2, here),
    fact(3, other),
    fact(4, here, { status: "archived" }),
    fact(5, gone, { status: "superseded" }),
  ],
  removedProjects: [{ projectId: gone, title: "Old app" }],
};

const ids = (projectId: ProjectId | null, query = "") => {
  const groups = groupMemoryFacts(snapshot, { projectId, query });
  const refs = (facts: ReadonlyArray<MemoryFact>) => facts.map(({ id }) => id);
  return {
    global: refs(groups.global),
    projects: groups.projects.map(({ projectId, facts }) => [projectId, refs(facts)]),
    inactive: refs(groups.inactive),
    removed: groups.removed.map(({ title, facts }) => [title, refs(facts)]),
  };
};

describe("groupMemoryFacts", () => {
  it("lists every project, and only one once it is chosen", () => {
    expect(ids(null)).toEqual({
      global: ["F1"],
      projects: [
        [here, ["F2"]],
        [other, ["F3"]],
      ],
      inactive: ["F4"],
      removed: [["Old app", ["F5"]]],
    });
    expect(ids(here)).toEqual({
      global: ["F1"],
      projects: [[here, ["F2"]]],
      inactive: ["F4"],
      removed: [],
    });
  });

  it("finds facts by their words in any order, or by id", () => {
    expect(ids(null, " replies  PREFERS ").global).toEqual(["F1"]);
    expect(ids(null, "f3")).toEqual({
      global: [],
      projects: [[other, ["F3"]]],
      inactive: [],
      removed: [],
    });
  });
});
