import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { type MemoryFact } from "@t3tools/contracts/memory";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import * as MemorySnapshots from "../../../memory/MemorySnapshots.ts";
import * as MemoryStore from "../../../memory/MemoryStore.ts";
import * as MemoryTimeline from "../../../memory/MemoryTimeline.ts";
import { nodeRef, parseNodeRef } from "../../../memory/timelineTree.ts";
import { shownFactIds } from "../../../memory/wakeBlock.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller, unavailable } from "../../threadAccess.ts";
import { MemoryToolkit } from "./tools.ts";

const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

const invalid = (error: { readonly message: string }) =>
  Effect.fail(new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }));

const failures = {
  MemoryStoreError: () => Effect.fail(unavailable()),
  MemoryUnavailableError: invalid,
};

const inactive = (error: MemoryStore.MemoryFactInactiveError) =>
  invalid({
    message:
      error.replacement === null
        ? error.message
        : `${error.message} Use ${error.replacement} instead.`,
  });

const toResult = ({ id, scope, text, status, supersededBy }: MemoryFact) => ({
  id,
  scope,
  text,
  status,
  supersededBy,
});

const dates = ({
  firstDate,
  lastDate,
}: {
  readonly firstDate: string;
  readonly lastDate: string;
}) => (firstDate === lastDate ? firstDate : `${firstDate} to ${lastDate}`);

/**
 * The calling thread, when it may read memory. Every link is refused, full access included:
 * memory is the user's own, and a linked machine or a guest would see what its agent answers.
 */
const readingThread = Effect.fn("MemoryToolkit.readingThread")(
  function* () {
    const context = yield* loadCaller();
    const thread = context.caller;
    if (thread === undefined) return yield* denied("Only an agent in a T3 thread can use memory.");
    if (callerLinkOrigin(context) !== undefined || thread.delegatedFrom != null) {
      return yield* denied("Work started from a linked environment cannot use this one's memory.");
    }
    const store = yield* MemoryStore.MemoryStore;
    if ((yield* store.mode(thread.projectId)) === "off") {
      return yield* denied("Memory is off for this project.");
    }
    const snapshots = yield* MemorySnapshots.MemorySnapshots;
    if (yield* snapshots.sharedWithGuest(thread.id)) {
      return yield* denied("Memory is off while this thread is shared with a guest.");
    }
    return { thread, subagent: context.scope.thread?.subagent === true };
  },
  Effect.catchTags({ MemoryStoreError: failures.MemoryStoreError }),
);

const changingThread = readingThread().pipe(
  Effect.flatMap(({ thread, subagent }) =>
    subagent || !isListedThreadLineage(thread.lineage)
      ? Effect.fail(
          denied("Only the main thread can change memory. Report the fact to your parent."),
        )
      : Effect.succeed(thread),
  ),
);

export const layer = McpToolAccess.toLayer(MemoryToolkit, {
  memory_search: McpToolAccess.readsAsCaller(({ query, scope }) =>
    Effect.gen(function* () {
      const { thread } = yield* readingThread();
      const store = yield* MemoryStore.MemoryStore;
      const { facts, leaves } = yield* store.search({
        query,
        scope: scope ?? "project",
        projectId: thread.projectId,
      });
      return {
        facts: facts.map(toResult),
        threads: leaves.map((leaf) => ({
          id: nodeRef(leaf, leaf.projectId === thread.projectId ? undefined : leaf.projectNo),
          dates: dates(leaf),
          text: leaf.text,
          threadId: leaf.threadId,
          projectId: leaf.projectId,
        })),
      };
    }).pipe(Effect.catchTags(failures)),
  ),
  memory_write: McpToolAccess.actsAsCaller(({ scope, text, supersedes_id }) =>
    Effect.gen(function* () {
      const thread = yield* changingThread;
      const store = yield* MemoryStore.MemoryStore;
      const origin = { text, createdBy: "agent", sourceThreadId: thread.id } as const;
      const fact =
        supersedes_id === undefined
          ? yield* store.addFact({
              ...origin,
              home: scope === "global" ? null : thread.projectId,
            })
          : yield* store.replaceFact({
              ...origin,
              id: supersedes_id,
              projectId: thread.projectId,
            });
      const snapshots = yield* MemorySnapshots.MemorySnapshots;
      const block = yield* snapshots.preview(thread.projectId);
      return {
        fact: toResult(fact),
        shownToNewThreads: block !== undefined && shownFactIds(block).has(fact.id),
      };
    }).pipe(
      Effect.catchTags({
        ...failures,
        MemoryFactNotFoundError: invalid,
        MemoryFactSizeError: invalid,
        MemoryFactSecretError: invalid,
        MemoryFactInactiveError: inactive,
      }),
    ),
  ),
  memory_forget: McpToolAccess.actsAsCaller(({ id, reason }) =>
    Effect.gen(function* () {
      const thread = yield* changingThread;
      const store = yield* MemoryStore.MemoryStore;
      const fact = yield* store.archiveFact({
        id,
        projectId: thread.projectId,
        ...(reason === undefined ? {} : { reason }),
      });
      return { fact: toResult(fact) };
    }).pipe(
      Effect.catchTags({
        ...failures,
        MemoryFactNotFoundError: invalid,
        MemoryFactSecretError: invalid,
        MemoryFactInactiveError: inactive,
      }),
    ),
  ),
  memory_zoom: McpToolAccess.readsAsCaller(({ node_id }) =>
    Effect.gen(function* () {
      const { thread } = yield* readingThread();
      const store = yield* MemoryStore.MemoryStore;
      const timeline = yield* MemoryTimeline.MemoryTimeline;
      const { projectNo, ...range } = parseNodeRef(node_id);
      const kept = (yield* store.timelineProjects()).map(({ projectId }) => projectId);
      const found = yield* timeline.expand({
        ...range,
        projectNo,
        projectIds: projectNo === undefined ? kept.filter((id) => id === thread.projectId) : kept,
      });
      const toNode = (node: MemoryTimeline.TimelineNode) => ({
        id: nodeRef(node, projectNo),
        dates: dates(node),
        text: node.text,
        state: node.state,
      });
      if (found !== undefined && found.node.span > 1) {
        return {
          kind: "branch" as const,
          node: toNode(found.node),
          children: found.children.map(toNode),
        };
      }
      // A deleted entry has no thread left to read.
      if (found === undefined || found.node.state === "deleted" || found.node.title === null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "No timeline entry you can read has that id.",
        });
      }
      const { threadId, title, firstRun, lastRun } = found.node;
      return {
        kind: "thread" as const,
        node: toNode(found.node),
        threadId: threadId!,
        title,
        firstRun: firstRun!,
        lastRun: lastRun!,
      };
    }).pipe(Effect.catchTags(failures)),
  ),
});
