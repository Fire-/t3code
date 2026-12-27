import type { MemoryFact, MemoryFactsSnapshot } from "@t3tools/contracts/memory";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { singleLine } from "@t3tools/shared/memoryText";

interface ProjectFacts {
  readonly projectId: ProjectId;
  readonly facts: ReadonlyArray<MemoryFact>;
}

export interface MemoryFactGroups {
  readonly global: ReadonlyArray<MemoryFact>;
  readonly projects: ReadonlyArray<ProjectFacts>;
  /** Archived facts and those a newer one replaced. */
  readonly inactive: ReadonlyArray<MemoryFact>;
  /** Facts in any status whose project no longer exists. No thread reads them. */
  readonly removed: ReadonlyArray<ProjectFacts & { readonly title: string }>;
}

/** Sorts facts into the settings page's lists. A `projectId` leaves out every other project. */
export function groupMemoryFacts(
  snapshot: MemoryFactsSnapshot,
  { projectId, query }: { readonly projectId: ProjectId | null; readonly query: string },
): MemoryFactGroups {
  const words = singleLine(query).toLowerCase().split(" ");
  const matching = snapshot.facts.filter((fact) => {
    if (projectId !== null && fact.projectId !== null && fact.projectId !== projectId) return false;
    const text = `${fact.id} ${fact.text}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
  const removedIds = new Set(snapshot.removedProjects.map((project) => project.projectId));
  const current = matching.filter(
    (fact) => fact.projectId === null || !removedIds.has(fact.projectId),
  );
  const active = current.filter(({ status }) => status === "active");
  const projectIds = [
    ...new Set(active.flatMap((fact) => (fact.projectId === null ? [] : [fact.projectId]))),
  ];
  return {
    global: active.filter((fact) => fact.projectId === null),
    projects: projectIds.map((id) => ({
      projectId: id,
      facts: active.filter((fact) => fact.projectId === id),
    })),
    inactive: current.filter(({ status }) => status !== "active"),
    removed: snapshot.removedProjects
      .map((project) => ({
        ...project,
        facts: matching.filter((fact) => fact.projectId === project.projectId),
      }))
      .filter(({ facts }) => facts.length > 0),
  };
}
