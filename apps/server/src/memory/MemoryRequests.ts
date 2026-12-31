import {
  MemoryRequestError,
  type MemoryDeleteFactInput,
  type MemoryDeleteTimelineInput,
  type MemoryFact,
  type MemoryFactRef,
  type MemoryFactsSnapshot,
  type MemoryListTimelineInput,
  type MemoryPreviewInput,
  type MemorySaveFactInput,
  type MemorySetFactArchivedInput,
  type MemoryTimeline as MemoryTimelineView,
} from "@t3tools/contracts/memory";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as MemorySnapshots from "./MemorySnapshots.ts";
import * as MemoryStore from "./MemoryStore.ts";
import * as MemoryTimeline from "./MemoryTimeline.ts";
import { nodeRef, parseNodeRef } from "./timelineTree.ts";
import { shownFactIds } from "./wakeBlock.ts";

const REASONS = {
  MemoryStoreError: "failed",
  MemoryUnavailableError: "unavailable",
  MemoryFactNotFoundError: "not-found",
  MemoryFactSizeError: "size",
  MemoryFactSecretError: "secret",
  MemoryFactInactiveError: "inactive",
  MemoryFactDuplicateError: "duplicate",
} as const satisfies Record<string, MemoryRequestError["reason"]>;

const toRequestError = (error: { readonly _tag: keyof typeof REASONS; readonly message: string }) =>
  new MemoryRequestError({ reason: REASONS[error._tag], message: error.message });

/** What the memory settings page can ask for. */
export const make = Effect.gen(function* () {
  const store = yield* MemoryStore.MemoryStore;
  const snapshots = yield* MemorySnapshots.MemorySnapshots;
  const timeline = yield* MemoryTimeline.MemoryTimeline;
  const projects = yield* ProjectStore.ProjectStoreV2;

  const withRemovedProjects = Effect.fnUntraced(function* (facts: ReadonlyArray<MemoryFact>) {
    const projectIds = [
      ...new Set(facts.flatMap(({ projectId }) => (projectId === null ? [] : [projectId]))),
    ];
    if (projectIds.length === 0) return { facts, removedProjects: [] };
    const rows = yield* projects
      .list({ projectIds, includeDeleted: true })
      .pipe(
        Effect.mapError(
          (cause) => new MemoryStore.MemoryStoreError({ operation: "subscribeFacts", cause }),
        ),
      );
    const byId = new Map(rows.map((row) => [row.projectId, row]));
    return {
      facts,
      removedProjects: projectIds.flatMap((projectId) => {
        const row = byId.get(projectId);
        return row !== undefined && row.deletedAt === null
          ? []
          : [{ projectId, title: row?.title ?? "" }];
      }),
    } satisfies MemoryFactsSnapshot;
  });

  const subscribeFacts = () =>
    store
      .subscribeFacts()
      .pipe(Stream.mapEffect(withRemovedProjects), Stream.mapError(toRequestError));

  const saveFact = Effect.fn("MemoryRequests.saveFact")(function* (input: MemorySaveFactInput) {
    const { text, pinned, projectId: home } = input;
    const allowSecret = input.allowSecret === true;
    if (input.id !== undefined) {
      return yield* store.editFact({ id: input.id, home, text, pinned, allowSecret });
    }
    const fact = yield* store.addFact({ home, text, pinned, createdBy: "user", allowSecret });
    // Adding text that is already saved returns the saved fact, which may not be pinned yet.
    return pinned && !fact.pinned
      ? yield* store.editFact({ id: fact.id, home, text, pinned, allowSecret })
      : fact;
  }, Effect.mapError(toRequestError));

  const setFactArchived = Effect.fn("MemoryRequests.setFactArchived")(function* ({
    id,
    archived,
  }: MemorySetFactArchivedInput) {
    return yield* archived ? store.archiveFact({ id }) : store.restoreFact(id);
  }, Effect.mapError(toRequestError));

  const deleteFact = Effect.fn("MemoryRequests.deleteFact")(function* (
    input: MemoryDeleteFactInput,
  ) {
    yield* store.deleteFact(input);
  }, Effect.mapError(toRequestError));

  const preview = Effect.fn("MemoryRequests.preview")(function* ({
    projectId,
  }: MemoryPreviewInput) {
    const block = yield* snapshots.preview(projectId);
    return {
      block: block ?? null,
      factIds: block === undefined ? [] : ([...shownFactIds(block)] as Array<MemoryFactRef>),
    };
  }, Effect.mapError(toRequestError));

  const listTimeline = Effect.fn("MemoryRequests.listTimeline")(function* ({
    projectId,
    node,
  }: MemoryListTimelineInput) {
    const entries =
      node === undefined
        ? yield* timeline.top(projectId)
        : ((yield* timeline.expand({ projectIds: [projectId], ...parseNodeRef(node) }))?.children ??
          []);
    return {
      entries: entries
        .filter(({ state }) => state !== "deleted")
        .map((entry) => ({
          id: nodeRef(entry),
          firstDate: entry.firstDate,
          lastDate: entry.lastDate,
          text: entry.text,
          expandable: entry.span > 1,
          thread:
            entry.threadId === null || entry.title === null
              ? null
              : { threadId: entry.threadId, title: entry.title },
        })),
    } satisfies MemoryTimelineView;
  }, Effect.mapError(toRequestError));

  const deleteTimeline = Effect.fn("MemoryRequests.deleteTimeline")(
    function* ({ projectId, node }: MemoryDeleteTimelineInput) {
      if (node === undefined) return yield* timeline.clear(projectId);
      const { start, span } = parseNodeRef(node);
      if (span !== 1) {
        return yield* new MemoryRequestError({
          reason: "not-found",
          message: "Only the entry of a single thread can be deleted.",
        });
      }
      yield* timeline.deleteLeaf(projectId, start);
    },
    Effect.catchTags({
      MemoryStoreError: (error) => Effect.fail(toRequestError(error)),
      MemoryUnavailableError: (error) => Effect.fail(toRequestError(error)),
    }),
  );

  return {
    subscribeFacts,
    saveFact,
    setFactArchived,
    deleteFact,
    preview,
    listTimeline,
    deleteTimeline,
  };
});
