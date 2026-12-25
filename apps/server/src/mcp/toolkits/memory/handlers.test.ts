import { assert, describe, it } from "@effect/vitest";
import { type AgentMemoryMode } from "@t3tools/contracts/settings";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { MemoryFactRef } from "@t3tools/contracts/memory";
import { type OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Tool from "effect/ai/Tool";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import * as MemorySnapshots from "../../../memory/MemorySnapshots.ts";
import * as MemoryStore from "../../../memory/MemoryStore.ts";
import * as MemoryTimeline from "../../../memory/MemoryTimeline.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as MemoryHandlers from "./handlers.ts";
import { MemoryToolkit } from "./tools.ts";

const EPOCH = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const project = ProjectId.make("project");
const otherProject = ProjectId.make("other");
const codex = ProviderInstanceId.make("codex");

const seedProjects = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const id of [project, otherProject]) {
      yield* sql`INSERT INTO projection_projects ${sql.insert({
        project_id: id,
        title: id,
        workspace_root: `/tmp/${id}`,
        scripts_json: "[]",
        created_at: DateTime.formatIso(EPOCH),
        updated_at: DateTime.formatIso(EPOCH),
      })}`;
    }
  }),
);

const layer = Layer.mergeAll(
  McpToolAccess.HandlersLayer.layer(MemoryHandlers.layer),
  seedProjects,
).pipe(
  Layer.provideMerge(
    MemorySnapshots.layer.pipe(
      Layer.provideMerge(MemoryTimeline.layer),
      Layer.provideMerge(MemoryStore.layer),
    ),
  ),
  Layer.provideMerge(
    McpToolkitSupport.makeMcpTestBaseLayer({ prefix: "t3-mcp-memory-", name: "mcp-memory" }),
  ),
);

/** A thread with a live run, as the agent calling the tool has. */
const seedCaller = Effect.fnUntraced(function* (
  name: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(name);
  const runId = RunId.make(`run:${name}`);
  yield* projections.apply({
    id: EventId.make(`thread:${name}`),
    type: "thread.created",
    threadId,
    occurredAt: EPOCH,
    payload: {
      ...idleThreadProjection({ ...liveThreadShell(threadId), projectId: project }).thread,
      ...overrides,
    },
  });
  yield* projections.apply({
    id: EventId.make(runId),
    type: "run.updated",
    threadId,
    runId,
    occurredAt: EPOCH,
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: codex,
      modelSelection: { instanceId: codex, model: "gpt-5" },
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${name}`),
      rootNodeId: null,
      activeAttemptId: null,
      status: "running",
      requestedAt: EPOCH,
      startedAt: EPOCH,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  return threadId;
});

const childOf = (
  parent: ThreadId,
  name: string,
  lineage: Partial<OrchestrationV2AppThread["lineage"]>,
): Partial<OrchestrationV2AppThread> => ({
  lineage: {
    parentThreadId: parent,
    relationshipToParent: null,
    rootThreadId: ThreadId.make(name),
    ...lineage,
  },
});

type Caller = Pick<McpInvocationContext.McpInvocationScope, "thread" | "client">;

const threadCaller = (threadId: ThreadId, subagent = false): Caller => ({
  thread: {
    threadId,
    providerSessionId: `session:${threadId}`,
    providerInstanceId: codex,
    subagent,
  },
  client: undefined,
});

const call = Effect.fnUntraced(function* <Name extends keyof typeof MemoryToolkit.tools>(
  caller: Caller,
  name: Name,
  params: Tool.Parameters<(typeof MemoryToolkit.tools)[Name]>,
) {
  const toolkit = yield* MemoryToolkit;
  const results = yield* toolkit.handle(name, params as never).pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "memory-test",
      capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
      issuedAt: 1,
      ...caller,
    }),
  );
  return results.at(-1)!.result as
    | Tool.Success<(typeof MemoryToolkit.tools)[Name]>
    | OrchestratorMcpFailure;
});

const isFailure = Schema.is(OrchestratorMcpFailure);

const succeeds = <A>(result: A | OrchestratorMcpFailure) => {
  if (isFailure(result)) return assert.fail(result.message);
  return result as Exclude<A, OrchestratorMcpFailure>;
};

const fails = (result: unknown) => {
  assert.instanceOf(result, OrchestratorMcpFailure);
  return { code: result.code, message: result.message };
};

const setMode = (agentMemory: AgentMemoryMode) =>
  ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((settings) =>
      settings.updateSettings({ projectSettingsOverrides: { [project]: { agentMemory } } }),
    ),
  );

const PARENT_ONLY = "Only the main thread can change memory. Report the fact to your parent.";

describe("memory toolkit", () => {
  it.effect("saves, corrects, finds and forgets a fact", () =>
    Effect.gen(function* () {
      const caller = threadCaller(yield* seedCaller("main"));
      const saved = succeeds(
        yield* call(caller, "memory_write", { scope: "project", text: "Tests run with vitest" }),
      );
      assert.deepEqual(saved, {
        fact: {
          id: MemoryFactRef.make("F1"),
          scope: "project",
          text: "Tests run with vitest",
          status: "active",
          supersededBy: null,
        },
        shownToNewThreads: true,
      });

      const corrected = succeeds(
        yield* call(caller, "memory_write", {
          scope: "project",
          text: "Tests run with node:test",
          supersedes_id: saved.fact.id,
        }),
      );
      const { facts } = succeeds(yield* call(caller, "memory_search", { query: "tests" }));
      assert.deepEqual(
        facts.map(({ id, status, supersededBy }) => ({ id, status, supersededBy })),
        [
          { id: corrected.fact.id, status: "active", supersededBy: null },
          { id: saved.fact.id, status: "superseded", supersededBy: corrected.fact.id },
        ],
      );
      assert.include(
        fails(yield* call(caller, "memory_forget", { id: saved.fact.id })).message,
        `Use ${corrected.fact.id} instead.`,
      );

      const forgotten = succeeds(yield* call(caller, "memory_forget", { id: corrected.fact.id }));
      assert.strictEqual(forgotten.fact.status, "archived");
      const store = yield* MemoryStore.MemoryStore;
      assert.deepEqual(yield* store.activeFacts(project), []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("says when a saved fact does not fit in what new threads get", () =>
    Effect.gen(function* () {
      const caller = threadCaller(yield* seedCaller("full"));
      const store = yield* MemoryStore.MemoryStore;
      yield* Effect.forEach(Array.from({ length: 40 }), (_, index) =>
        store.addFact({
          home: project,
          text: `${index} ${"x".repeat(170)}`,
          pinned: true,
          createdBy: "user",
        }),
      );
      const saved = succeeds(
        yield* call(caller, "memory_write", { scope: "project", text: "y".repeat(180) }),
      );
      assert.isFalse(saved.shownToNewThreads);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("answers the same for another project's fact and one that does not exist", () =>
    Effect.gen(function* () {
      const caller = threadCaller(yield* seedCaller("curious"));
      const store = yield* MemoryStore.MemoryStore;
      const hidden = yield* store.addFact({
        home: otherProject,
        text: "Belongs elsewhere",
        createdBy: "user",
      });
      const missing = MemoryFactRef.make("F999");
      assert.deepEqual(
        fails(yield* call(caller, "memory_forget", { id: hidden.id })),
        fails(yield* call(caller, "memory_forget", { id: missing })),
      );
      const rewrite = { scope: "project", text: "Taken over" } as const;
      assert.deepEqual(
        fails(yield* call(caller, "memory_write", { ...rewrite, supersedes_id: hidden.id })),
        fails(yield* call(caller, "memory_write", { ...rewrite, supersedes_id: missing })),
      );
      assert.strictEqual((yield* store.activeFacts(otherProject))[0]?.id, hidden.id);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "opens timeline entries down to their thread, and hides what the caller may not see",
    () =>
      Effect.gen(function* () {
        const caller = threadCaller(yield* seedCaller("main"));
        const timeline = yield* MemoryTimeline.MemoryTimeline;
        const summarize = Effect.fnUntraced(function* (name: string, projectId: ProjectId) {
          const threadId = yield* seedCaller(name, { title: `Title of ${name}`, projectId });
          yield* timeline.follow({ threadId, projectId, coveredThrough: 0 });
          yield* timeline.addLeaf({
            threadId,
            projectId,
            coveredThrough: 0,
            firstRun: 1,
            lastRun: 3,
            text: `Moved retries to a queue (${name})`,
            firstDate: "2026-11-01",
            lastDate: "2026-11-03",
            endedAt: "2026-11-03T12:00:00.000Z",
            writtenBy: "test",
          });
        });
        for (const name of ["one", "two"]) yield* summarize(name, project);
        yield* summarize("away", otherProject);
        const zoom = (node_id: string) => call(caller, "memory_zoom", { node_id });

        const branch = succeeds(yield* zoom("N0+2"));
        assert.deepEqual(branch, {
          kind: "branch",
          node: { id: "N0+2", dates: "2026-11-01 to 2026-11-03", text: null, state: "pending" },
          children: ["one", "two"].map((name, start) => ({
            id: `N${start}+1`,
            dates: "2026-11-01 to 2026-11-03",
            text: `Moved retries to a queue (${name})`,
            state: "ready" as const,
          })),
        });
        const { threads } = succeeds(
          yield* call(caller, "memory_search", { query: "away", scope: "all" }),
        );
        assert.deepEqual(
          threads.map(({ id, threadId }) => ({ id, threadId })),
          [{ id: "P2:N0+1", threadId: ThreadId.make("away") }],
        );
        assert.deepInclude(succeeds(yield* zoom("P2:N0+1")), {
          kind: "thread",
          threadId: ThreadId.make("away"),
          title: "Title of away",
          firstRun: 1,
          lastRun: 3,
        });

        const missing = fails(yield* zoom("N900+1"));
        yield* timeline.deleteLeaf(project, 0);
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateSettings({
          projectSettingsOverrides: { [otherProject]: { agentMemory: "off" } },
        });
        for (const hidden of ["P2:N0+1", "P99:N0+1", "N0+1", "N1+2", "N0+3"]) {
          assert.deepEqual(fails(yield* zoom(hidden)), missing, hidden);
        }
      }).pipe(Effect.provide(layer)),
  );

  it.effect("lets child threads read memory but not change it", () =>
    Effect.gen(function* () {
      const parent = yield* seedCaller("parent");
      const store = yield* MemoryStore.MemoryStore;
      const fact = yield* store.addFact({ home: project, text: "Known", createdBy: "user" });
      const children = [
        threadCaller(
          yield* seedCaller(
            "subagent",
            childOf(parent, "subagent", { relationshipToParent: "subagent" }),
          ),
          true,
        ),
        threadCaller(
          yield* seedCaller(
            "side",
            childOf(parent, "side", { relationshipToParent: "fork", sideChat: true }),
          ),
        ),
        threadCaller(
          yield* seedCaller("step", {
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: ThreadId.make("step"),
              workflowStep: true,
            },
          }),
        ),
      ];
      for (const child of children) {
        const { facts } = succeeds(yield* call(child, "memory_search", { query: "known" }));
        assert.lengthOf(facts, 1);
        assert.strictEqual(
          fails(yield* call(child, "memory_zoom", { node_id: "N0+1" })).code,
          "invalid_request",
        );
        const refusal = { code: "capability_denied", message: PARENT_ONLY } as const;
        assert.deepEqual(
          fails(yield* call(child, "memory_write", { scope: "global", text: "New" })),
          refusal,
        );
        assert.deepEqual(fails(yield* call(child, "memory_forget", { id: fact.id })), refusal);
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "refuses links at any access, outside clients, guests and projects without memory",
    () =>
      Effect.gen(function* () {
        const store = yield* MemoryStore.MemoryStore;
        const fact = yield* store.addFact({ home: project, text: "Private", createdBy: "user" });
        const shared = yield* seedCaller("shared", {
          guestShare: {
            id: "share" as never,
            host: "guest.example",
            createdAt: DateTime.formatIso(EPOCH),
            expiresAt: "2999-01-01T00:00:00.000Z",
            guestName: null,
            messages: [],
          },
        });
        const refused = Effect.fnUntraced(function* (caller: Caller, code: string) {
          const results = [
            yield* call(caller, "memory_search", { query: "private" }),
            yield* call(caller, "memory_write", { scope: "global", text: "New" }),
            yield* call(caller, "memory_forget", { id: fact.id }),
            yield* call(caller, "memory_zoom", { node_id: "N0+1" }),
          ];
          assert.deepEqual(
            results.map((result) => fails(result).code),
            [code, code, code, code],
          );
        });

        yield* refused(
          threadCaller(
            yield* seedCaller("linked", {
              linkOrigin: { sessionId: "link", label: "VPS", access: "full-access" } as never,
            }),
          ),
          "capability_denied",
        );
        yield* refused(
          {
            thread: undefined,
            client: { sessionId: "outside", label: "Outside", access: "full-access" },
          },
          "thread_credential_required",
        );
        yield* refused(threadCaller(shared), "capability_denied");
        yield* refused(
          threadCaller(
            yield* seedCaller(
              "shared-child",
              childOf(shared, "shared-child", { relationshipToParent: "subagent" }),
            ),
            true,
          ),
          "capability_denied",
        );
        yield* setMode("off");
        yield* refused(threadCaller(yield* seedCaller("off")), "capability_denied");
        assert.lengthOf(yield* store.listFacts(), 1);
      }).pipe(Effect.provide(layer)),
  );
});
