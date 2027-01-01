import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import {
  gitManagerTestLayer,
  pullRequestServiceTestLayer,
} from "../../testkit/PullRequestFixtures.ts";
import * as GitManager from "../git/GitManager.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";

const layerSql = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const now = DateTime.makeUnsafe("2026-09-04T12:00:00Z");
const old = DateTime.subtract(now, { days: 10 });
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "test-model" };

const createThread = Effect.fn(function* (
  name: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make(`thread:settlement:${name}`);
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:settlement"),
    title: name,
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feature",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: old,
    updatedAt: old,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
  yield* store.apply({
    id: EventId.make(`event:${threadId}`),
    type: "thread.created",
    threadId,
    occurredAt: old,
    payload: thread,
  });
  return threadId;
});

const createRun = Effect.fn(function* (
  threadId: ThreadId,
  status: OrchestrationV2Run["status"] = "completed",
  ordinal = 1,
  overrides: Partial<OrchestrationV2Run> = {},
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const runId = RunId.make(`run:${threadId}:${ordinal}`);
  yield* store.apply({
    id: EventId.make(`event:${runId}`),
    type: "run.created",
    threadId,
    occurredAt: old,
    payload: {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${runId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: old,
      startedAt: status === "queued" ? null : old,
      completedAt: ["completed", "rolled_back", "failed"].includes(status) ? old : null,
      checkpointId: null,
      contextHandoffId: null,
      ...overrides,
    },
  });
  return runId;
});

const createItem = Effect.fn(function* (
  threadId: ThreadId,
  runId: RunId,
  status: "idle" | "running" | "completed",
  persistent = false,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  yield* store.apply({
    id: EventId.make(`event:item:${runId}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: old,
    payload: {
      id: TurnItemId.make(`item:${runId}`),
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "dynamic_tool",
      status,
      title: null,
      startedAt: old,
      completedAt: status === "completed" ? old : null,
      updatedAt: old,
      toolName: "background",
      input: persistent ? { persistent: true } : null,
      output: null,
    },
  });
});

it.effect(
  "sql: discovers settlement work with the same activity and background semantics as the shell",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const idle = yield* createThread("idle");
      const completed = yield* createThread("completed");
      yield* createRun(completed);
      for (const [name, overrides] of [
        ["archived", { archivedAt: old }],
        ["deleted", { deletedAt: old }],
        ["settled", { settledOverride: "settled" }],
        ["unsettled", { settledOverride: "active" }],
        ["pinned", { pinnedAt: old }],
        ["auto-settle-disabled", { autoSettleDisabledAt: old }],
      ] satisfies ReadonlyArray<readonly [string, Partial<OrchestrationV2AppThread>]>) {
        yield* createRun(yield* createThread(name, overrides));
      }
      for (const status of ["preparing", "starting", "running", "waiting"] as const) {
        yield* createRun(yield* createThread(status), status);
      }
      const queued = yield* createThread("queued");
      yield* createRun(queued, "queued");
      const blocked = yield* createThread("blocked");
      yield* store.apply({
        id: EventId.make("event:settlement:request"),
        type: "runtime-request.updated",
        threadId: blocked,
        occurredAt: old,
        payload: {
          id: RuntimeRequestId.make("request:settlement"),
          nodeId: NodeId.make("node:settlement"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "not_resumable", reason: "Process stopped" },
          createdAt: old,
          resolvedAt: null,
        },
      });
      const recent = yield* createThread("recent-message");
      yield* createRun(recent);
      yield* store.apply({
        id: EventId.make("event:settlement:message"),
        type: "message.updated",
        threadId: recent,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: MessageId.make("message:settlement:recent"),
          threadId: recent,
          runId: null,
          nodeId: null,
          role: "user",
          text: "Next turn",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      const snoozed = yield* createThread("snoozed", {
        snoozedUntil: DateTime.add(now, { days: 1 }),
        snoozedAt: now,
      });
      yield* createRun(snoozed);
      const woke = yield* createThread("woke", {
        snoozedUntil: DateTime.add(now, { days: 1 }),
        snoozedAt: DateTime.subtract(old, { days: 1 }),
      });
      yield* createRun(woke, "failed");
      const background = yield* createThread("idle-background");
      yield* createItem(background, yield* createRun(background), "idle");
      const persistent = yield* createThread("persistent-monitor");
      yield* createItem(persistent, yield* createRun(persistent), "running", true);
      const rolledBack = yield* createThread("rolled-back-background");
      yield* createItem(rolledBack, yield* createRun(rolledBack, "rolled_back"), "running");
      yield* createRun(rolledBack, "completed", 2);
      const roster = yield* createThread("provider-roster");
      yield* createRun(roster);
      yield* store.apply({
        id: EventId.make("event:settlement:roster"),
        type: "provider-thread.updated",
        threadId: roster,
        occurredAt: old,
        payload: {
          id: ProviderThreadId.make("provider-thread:settlement"),
          appThreadId: roster,
          ownerNodeId: null,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          providerSessionId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: old,
          updatedAt: old,
          pendingBackgroundTasks: [{ taskId: "running-task", kind: "subagent" }],
        },
      });
      // A scheduled check's blank reply is quiet; a report is not.
      const checks = new Map<string, ThreadId>();
      for (const [name, reply] of [
        ["quiet-check", " \n\t "],
        ["reported-check", "Host is offline."],
      ] as const) {
        const threadId = yield* createThread(name);
        const runId = yield* createRun(threadId);
        checks.set(name, threadId);
        for (const [id, role, text] of [
          [`message:${runId}`, "user", "Report outages only."],
          [`message:${runId}:reply`, "assistant", reply],
        ] as const) {
          yield* store.apply({
            id: EventId.make(`event:${id}`),
            type: "message.updated",
            threadId,
            occurredAt: old,
            payload: {
              createdBy: "agent",
              creationSource: "server",
              id: MessageId.make(id),
              threadId,
              runId,
              nodeId: null,
              role,
              text,
              attachments: [],
              streaming: false,
              ...(role === "user" ? { scheduledTaskId: ScheduledTaskId.make("task:check") } : {}),
              createdAt: old,
              updatedAt: old,
            },
          });
        }
      }
      const candidates = yield* store.getSettlementCandidates();
      const shell = yield* store.getShellSnapshot({ location: "active" });
      const eligible = candidates.filter((thread) =>
        ThreadSettlementService.isAutoSettlementCandidate(thread, DateTime.toEpochMillis(now)),
      );
      assert.deepEqual(
        new Set(eligible.map((thread) => thread.id)),
        new Set([
          idle,
          completed,
          queued,
          snoozed,
          woke,
          background,
          persistent,
          rolledBack,
          ...checks.values(),
        ]),
      );
      assert.deepEqual(
        candidates.filter((thread) => thread.latestRunQuiet).map((thread) => thread.id),
        [checks.get("quiet-check")],
      );
      assert.deepEqual(
        new Set(eligible.map((thread) => thread.id)),
        new Set(
          shell.threads
            .filter((thread) =>
              ThreadSettlementService.isAutoSettlementCandidate(
                thread,
                DateTime.toEpochMillis(now),
              ),
            )
            .map((thread) => thread.id),
        ),
      );
      for (const candidate of candidates) {
        const expected = shell.threads.find((thread) => thread.id === candidate.id)!;
        assert.deepEqual(candidate.pendingBackgroundTasks, expected.pendingBackgroundTasks);
        const memory = ProjectionStore.threadShellFromProjection(
          yield* store.getThreadProjection(candidate.id),
        );
        assert.deepEqual(
          [expected.latestRunQuiet, memory.latestRunQuiet],
          [candidate.latestRunQuiet, candidate.latestRunQuiet],
        );
        const settings = {
          pullRequest: null,
          nowMs: DateTime.toEpochMillis(now),
          autoSettleAfterDays: 7,
          autoSettleOnMerge: false,
        };
        assert.deepEqual(
          ThreadSettlementService.resolveAutoSettlementAt({ ...settings, thread: candidate }),
          ThreadSettlementService.resolveAutoSettlementAt({
            ...settings,
            thread: {
              ...expected,
              latestResumingMessageAt: candidate.latestResumingMessageAt,
            },
          }),
        );
      }
      assert.equal(
        DateTime.formatIso((yield* store.getThread(completed)).createdAt),
        DateTime.formatIso(old),
      );
      assert.equal(
        (yield* store.getThread(ThreadId.make("missing")).pipe(Effect.flip))._tag,
        "ProjectionStoreThreadNotFoundError",
      );
    }).pipe(Effect.provide(layerSql)),
);

// regression: #18386
it.effect("sql: blocked tool calls hold settlement until the user opens the thread", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const denied = yield* createThread("denied");
    const deniedRun = yield* createRun(denied, "completed", 1, { permissionDenied: true });
    const held = yield* createThread("denied-held-successor");
    const heldBehind = yield* createRun(held, "completed", 1, { permissionDenied: true });
    yield* createRun(held, "queued", 2, { queueHeld: true });
    const opened = yield* createThread("denied-opened", { lastVisitedAt: old });
    yield* createRun(opened, "completed", 1, { permissionDenied: true });
    const reopened = yield* createThread("denied-visited-before", {
      lastVisitedAt: DateTime.subtract(old, { minutes: 1 }),
    });
    yield* createRun(reopened, "completed", 1, { permissionDenied: true });
    const answered = yield* createThread("denied-answered");
    yield* createRun(answered, "completed", 1, { permissionDenied: true });
    const answer = yield* createRun(answered, "completed", 2);

    const candidates = yield* store.getSettlementCandidates();
    const settles = (threadId: ThreadId) =>
      ThreadSettlementService.resolveAutoSettlementAt({
        thread: candidates.find((thread) => thread.id === threadId)!,
        pullRequest: null,
        nowMs: DateTime.toEpochMillis(now),
        autoSettleAfterDays: 7,
        autoSettleOnMerge: false,
      }) !== null;
    assert.deepEqual([denied, held, reopened, opened, answered].map(settles), [
      false,
      false,
      false,
      true,
      true,
    ]);
    // A delegated thread's outcome goes to its parent, so nobody has to open it.
    const blocked = candidates.find((thread) => thread.id === denied)!;
    const lineage = { ...blocked.lineage, relationshipToParent: "subagent" as const };
    assert.isTrue(
      ThreadSettlementService.isAutoSettlementCandidate(
        { ...blocked, lineage },
        DateTime.toEpochMillis(now),
      ),
    );

    const { threads } = yield* store.getShellSnapshot({ location: "active" });
    for (const [threadId, runId, permissionDenied] of [
      [denied, deniedRun, true],
      [held, heldBehind, true],
      [answered, answer, false],
    ] as const) {
      const memory = ProjectionStore.threadShellFromProjection(
        yield* store.getThreadProjection(threadId),
      );
      for (const shell of [threads.find((thread) => thread.id === threadId)!, memory]) {
        assert.equal(shell.latestRunId, runId);
        assert.equal(shell.latestRunPermissionDenied, permissionDenied);
      }
    }
  }).pipe(Effect.provide(layerSql)),
);

const pullRequestLink = (number: number) => ({
  host: "github.com",
  repository: "owner/repository",
  number,
  url: `https://github.com/owner/repository/pull/${number}`,
  source: "manual" as const,
  linkedAt: DateTime.formatIso(old),
  snapshot: null,
  stack: null,
});

it.effect("a shared branch lookup settles only threads that linked the PR before merge", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(now));
    const staleLookup = yield* Deferred.make<void>();
    const mergedLookup = yield* Deferred.make<void>();
    let stale = true;
    const mergedAt = DateTime.formatIso(DateTime.subtract(now, { hours: 2 }));
    const link = {
      ...pullRequestLink(42),
      source: "agent" as const,
      snapshot: {
        state: "merged" as const,
        title: "Branch change",
        headBranch: "feature",
        baseBranch: "main",
        isDraft: false,
        updatedAt: mergedAt,
        syncedAt: mergedAt,
        mergedAt,
      },
    };
    const dependencies = Layer.mergeAll(
      PendingSettleScripts.layer,
      pullRequestServiceTestLayer(),
      gitManagerTestLayer({
        branchPullRequest: () =>
          Deferred.succeed(stale ? staleLookup : mergedLookup, undefined).pipe(
            Effect.as({
              number: link.number,
              url: link.url,
              repositoryKey: `${link.host}/${link.repository}`,
              title: link.snapshot.title,
              headRef: "feature",
              baseRef: "main",
              updatedAt: mergedAt,
              ...(stale
                ? {
                    state: "closed" as const,
                    closedAt: DateTime.formatIso(DateTime.subtract(now, { hours: 3 })),
                  }
                : { state: "merged" as const, mergedAt }),
            }),
          ),
      }),
    ).pipe(
      Layer.provideMerge(
        makeMcpTestBaseLayer({
          settings: {
            sidebarAutoSettleOnMerge: false,
            sidebarAutoSettleAfterDays: 30,
            sidebarAutoSettleKeepPullRequests: true,
          },
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const fs = yield* FileSystem.FileSystem;
      yield* projects.create({
        projectId: ProjectId.make("project:settlement"),
        commandId: CommandId.make("settlement:project"),
        title: "Fork",
        workspaceRoot: yield* fs.makeTempDirectoryScoped(),
      });
      const unlinked = yield* createThread("unlinked");
      const owner = yield* createThread("owner", { pullRequests: [link] });
      const held = yield* createThread("held", { pullRequests: [link] });
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const canceled = { ...link, number: 43, url: pullRequestLink(43).url };
      const choose = (settleThread: boolean | null, pullRequests: ReadonlyArray<typeof link>) =>
        orchestrator.dispatch({
          type: "thread.pull-request.merge-settlement",
          commandId: CommandId.make(`merge-choice-${settleThread}-${pullRequests.length}`),
          threadId: held,
          pullRequests,
          settleThread,
        });
      yield* choose(null, [link]);
      yield* choose(false, [link]);
      yield* choose(true, [canceled]);
      yield* choose(null, [link, canceled]);
      assert.deepEqual(Object.values((yield* store.getThread(held)).settleOnMerge ?? {}), [false]);
      const missingTime = yield* createThread("missing-time", {
        pullRequests: [{ ...link, snapshot: { ...link.snapshot, mergedAt: null } }],
      });
      const late = yield* createThread("late", {
        pullRequests: [{ ...link, linkedAt: DateTime.formatIso(now) }],
      });
      const other = yield* createThread("other", {
        pullRequests: [
          {
            ...link,
            repository: "other/repository",
            url: "https://github.com/other/repository/pull/42",
          },
        ],
      });
      const unfinished = yield* createThread("unfinished", {
        pullRequests: [link, pullRequestLink(43)],
      });
      const stack = yield* createThread("stack", {
        settledOverride: "active",
        snoozedAt: DateTime.subtract(now, { hours: 1 }),
        snoozedUntil: DateTime.add(now, { hours: 1 }),
        pullRequests: [
          link,
          {
            ...pullRequestLink(43),
            source: "stack",
            snapshot: {
              ...link.snapshot,
              headBranch: "next",
              baseBranch: "feature",
              mergedAt: DateTime.formatIso(now),
            },
          },
        ],
      });
      const service = yield* ThreadSettlementService.make;
      yield* service.start();
      yield* Deferred.await(staleLookup);
      yield* service.drain;
      // A cached close before a reopen and merge must not bypass the merge setting.
      assert.isNull((yield* store.getThread(owner)).settledAt);

      stale = false;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ sidebarAutoSettleOnMerge: true });
      yield* Deferred.await(mergedLookup);
      yield* service.drain;
      const ids = [unlinked, owner, held, missingTime, late, other, unfinished, stack];
      const settled = yield* Effect.filter(ids, (id) =>
        store.getThread(id).pipe(Effect.map((thread) => thread.settledAt !== null)),
      );
      assert.deepEqual(settled, [owner, missingTime, stack]);
    }).pipe(Effect.provide(dependencies));
  }),
);

it.effect("sql: lists only active threads with pull request links, oldest first", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* createThread("no-links");
    yield* createThread("empty-links", { pullRequests: [] });
    const archived = yield* createThread("archived-link", {
      archivedAt: old,
      pullRequests: [pullRequestLink(1)],
    });
    const settled = yield* createThread("settled-link", {
      settledOverride: "settled",
      settledAt: old,
      updatedAt: DateTime.subtract(now, { days: 12 }),
      pullRequests: [pullRequestLink(2)],
    });
    const open = yield* createThread("open-link", {
      pullRequests: [pullRequestLink(3), pullRequestLink(4)],
    });

    const statements: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          const query = span.attributes.get("db.query.text");
          if (typeof query === "string") statements.push(query);
        };
        return span;
      },
    });
    const threads = yield* store.getThreadsWithPullRequests().pipe(Effect.withTracer(tracer));
    const withArchived = yield* store
      .getThreadsWithPullRequests(undefined, { includeArchived: true })
      .pipe(Effect.withTracer(tracer));
    const sweepQueries = statements.filter((statement) =>
      statement.includes("FROM orchestration_v2_projection_threads"),
    );
    assert.lengthOf(sweepQueries, 2);
    const sql = yield* SqlClient.SqlClient;
    // Both sweeps walk the pull request index in order instead of scanning and sorting every thread.
    for (const sweepQuery of sweepQueries) {
      const plan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${sweepQuery}`,
      ))
        .map((row) => row.detail)
        .join("\n");
      assert.include(plan, "orchestration_v2_projection_threads_pull_requests_idx");
      assert.notInclude(plan, "TEMP B-TREE");
    }
    assert.deepEqual(
      threads.map((thread) => [thread.id, thread.settledOverride, thread.pullRequests?.length]),
      [
        [settled, "settled", 1],
        [open, null, 2],
      ],
    );
    assert.deepEqual(
      (yield* store.getThreadsWithPullRequests(open)).map((thread) => thread.id),
      [open],
    );
    assert.deepEqual(
      withArchived.map((thread) => thread.id),
      [settled, archived, open],
    );
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: pull request sweeps decode only threads written since the last read", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const unchanged = yield* createThread("sweep-unchanged", {
      pullRequests: [pullRequestLink(1)],
    });
    const changed = yield* createThread("sweep-changed", { pullRequests: [pullRequestLink(2)] });
    const archived = yield* createThread("sweep-archived", {
      archivedAt: old,
      pullRequests: [pullRequestLink(3)],
    });
    const byId = (threads: ReadonlyArray<ProjectionStore.ProjectionThreadPullRequests>) =>
      new Map(threads.map((thread) => [thread.id, thread]));

    const first = byId(yield* store.getThreadsWithPullRequests());
    const withArchived = byId(
      yield* store.getThreadsWithPullRequests(undefined, { includeArchived: true }),
    );
    // The other variant reuses rows it shares with the active read.
    assert.strictEqual(withArchived.get(unchanged), first.get(unchanged));
    assert.isDefined(withArchived.get(archived));

    yield* createThread("sweep-changed", {
      pullRequests: [pullRequestLink(2), pullRequestLink(4)],
    });
    const sweepSpans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        if (span.name === "ProjectionStore.getThreadsWithPullRequests") sweepSpans.push(span);
        return span;
      },
    });
    const second = byId(yield* store.getThreadsWithPullRequests().pipe(Effect.withTracer(tracer)));
    assert.deepEqual(
      [
        "orchestration_v2.projection_row_count",
        "orchestration_v2.decode_cache_hit_count",
        "orchestration_v2.decode_cache_miss_count",
      ].map((key) => sweepSpans[0]?.attributes.get(key)),
      [2, 1, 1],
    );
    assert.strictEqual(second.get(unchanged), first.get(unchanged));
    assert.notStrictEqual(second.get(changed), first.get(changed));
    assert.deepEqual(
      second.get(changed)?.pullRequests?.map((link) => link.number),
      [2, 4],
    );
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: a subagent thread becomes a candidate once its parent is done", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* createThread("subagent-parent");
    const child = yield* createThread("subagent-child", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
    });
    const ids = () =>
      store.getSettlementCandidates().pipe(Effect.map((rows) => rows.map((row) => row.id)));
    assert.deepEqual(yield* ids(), [parent]);

    const parentThread = yield* store.getThread(parent);
    for (const [type, overrides] of [
      ["thread.settled", { settledOverride: "settled", settledAt: now }],
      ["thread.archived", { archivedAt: now }],
      ["thread.deleted", { deletedAt: now }],
    ] satisfies ReadonlyArray<
      readonly [
        "thread.settled" | "thread.archived" | "thread.deleted",
        Partial<OrchestrationV2AppThread>,
      ]
    >) {
      yield* store.apply({
        id: EventId.make(`event:settlement:subagent-parent:${type}`),
        type,
        threadId: parent,
        occurredAt: now,
        payload: { ...parentThread, ...overrides, updatedAt: now },
      });
      assert.deepEqual(yield* ids(), [child]);
    }
    const orphan = yield* createThread("orphan", {
      lineage: {
        parentThreadId: ThreadId.make("missing-parent"),
        relationshipToParent: "subagent",
        rootThreadId: parent,
      },
    });
    assert.deepEqual(new Set(yield* ids()), new Set([child, orphan]));
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: a finished subagent waits for its active parent to hold the result", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* createThread("result-parent");
    const child = yield* createThread("result-child", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
    });
    const ids = () =>
      store.getSettlementCandidates().pipe(Effect.map((rows) => rows.map((row) => row.id)));
    assert.deepEqual(yield* ids(), [parent]);

    const taskId = NodeId.make("node:result-task");
    for (const state of ["pending", "delivered"] as const) {
      yield* store.apply({
        id: EventId.make(`event:settlement:result-task:${state}`),
        type: "subagent.updated",
        threadId: parent,
        nodeId: taskId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: taskId,
          threadId: parent,
          runId: null,
          parentNodeId: NodeId.make("node:result-parent"),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          providerThreadId: null,
          childThreadId: child,
          nativeTaskRef: null,
          prompt: "Reply PONG",
          title: null,
          model: null,
          completionDelivery: { state, observedByRunId: null },
          status: "completed",
          result: "PONG",
          startedAt: old,
          completedAt: old,
          updatedAt: now,
        },
      });
      if (state === "pending") {
        yield* createRun(child, "completed");
        assert.deepEqual(yield* ids(), [parent]);
      }
    }
    assert.deepEqual(new Set(yield* ids()), new Set([parent, child]));
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: a native subagent that went idle after reporting back can settle", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* createThread("native-idle-parent");
    const child = yield* createThread("native-idle-child", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
    });
    const ids = () =>
      store.getSettlementCandidates().pipe(Effect.map((rows) => rows.map((row) => row.id)));
    const taskId = NodeId.make("node:native-idle-task");
    for (const completedAt of [null, old]) {
      yield* store.apply({
        id: EventId.make(`event:settlement:native-idle-task:${completedAt === null}`),
        type: "subagent.updated",
        threadId: parent,
        nodeId: taskId,
        driver: ProviderDriverKind.make("antigravity"),
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: taskId,
          threadId: parent,
          runId: null,
          parentNodeId: NodeId.make("node:native-idle-parent"),
          origin: "provider_native",
          createdBy: "agent",
          driver: ProviderDriverKind.make("antigravity"),
          providerInstanceId,
          providerThreadId: null,
          childThreadId: child,
          nativeTaskRef: null,
          prompt: "Research the bug",
          title: null,
          model: null,
          status: "idle",
          result: "Found it.",
          startedAt: old,
          completedAt,
          updatedAt: now,
        },
      });
      if (completedAt === null) assert.deepEqual(yield* ids(), [parent]);
    }
    assert.deepEqual(new Set(yield* ids()), new Set([parent, child]));
  }).pipe(Effect.provide(layerSql)),
);

it.effect("sql: settlement candidate sweep walks active shell index without temp sort", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* createThread("archived-thread", { archivedAt: old });
    yield* createThread("settled-thread", { settledOverride: "settled", settledAt: old });
    yield* createThread("pinned-thread", { pinnedAt: old });
    const older = yield* createThread("eligible-older", { updatedAt: old });
    const newer = yield* createThread("eligible-newer", { updatedAt: now });

    const statements: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          const query = span.attributes.get("db.query.text");
          if (typeof query === "string") statements.push(query);
        };
        return span;
      },
    });
    const sweep = yield* store.getSettlementCandidates().pipe(Effect.withTracer(tracer));
    const single = yield* store.getSettlementCandidates(newer).pipe(Effect.withTracer(tracer));

    const candidateQueries = statements.filter((statement) =>
      statement.includes("FROM orchestration_v2_projection_threads t"),
    );
    assert.lengthOf(candidateQueries, 2);

    const sql = yield* SqlClient.SqlClient;
    const sweepPlan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${candidateQueries[0]!}`,
    ))
      .map((row) => row.detail)
      .join("\n");
    assert.include(sweepPlan, "orchestration_v2_projection_threads_active_shell_idx");
    assert.notInclude(sweepPlan, "TEMP B-TREE");

    const singlePlan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${candidateQueries[1]!}`,
      [newer],
    ))
      .map((row) => row.detail)
      .join("\n");
    assert.include(singlePlan, "SEARCH t USING INDEX");
    assert.notInclude(singlePlan, "TEMP B-TREE");

    assert.deepEqual(
      sweep.map((thread) => thread.id),
      [older, newer],
    );
    assert.deepEqual(
      single.map((thread) => thread.id),
      [newer],
    );
  }).pipe(Effect.provide(layerSql)),
);

/** Only the methods a sweep over threads without pull requests calls. */
const partialService = <Identifier, Service>(
  tag: Context.Key<Identifier, Service>,
  methods: Partial<Service>,
) => Layer.succeed(tag, methods as Service);

const layerLaunchSettlement = (options: {
  readonly settings: Partial<ServerSettingsValue>;
  readonly events: Stream.Stream<OrchestrationV2DomainEvent>;
  readonly dispatch: Orchestrator.OrchestratorV2["Service"]["dispatch"];
  readonly busyTerminals: ReadonlySet<ThreadId>;
}) =>
  Layer.mergeAll(
    layerSql,
    NodeServices.layer,
    NodeCrypto.layer,
    ServerSettings.layerTest({
      sidebarAutoSettleAfterDays: null,
      sidebarAutoSettleOnMerge: false,
      ...options.settings,
    }),
    partialService(Orchestrator.OrchestratorV2, {
      streamReactorEvents: () => options.events,
      dispatch: options.dispatch,
    }),
    partialService(ProjectStore.ProjectStoreV2, { listShells: () => Effect.succeed([]) }),
    partialService(GitManager.GitManager, {}),
    partialService(PullRequestService.PullRequestService, {
      subscribeMerges: Effect.succeed(Stream.never),
      subscribeRefreshes: Stream.never,
    }),
    partialService(RepositoryIdentityResolver.RepositoryIdentityResolver, {}),
    partialService(TerminalManager.TerminalManager, {
      hasActiveSubprocess: ({ threadId }) =>
        Effect.sync(() => options.busyTerminals.has(ThreadId.make(threadId))),
    }),
    partialService(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {}),
    partialService(PendingSettleScripts.PendingSettleScripts, { unstarted: [] }),
  );

const launched = {
  createdBy: "agent",
  creationSource: "mcp",
} satisfies Partial<OrchestrationV2AppThread>;

/** Runs the real service over the stored threads and reports which ones it settles. */
const launchSettlement = Effect.fn(function* (
  settings: Partial<ServerSettingsValue>,
  body: (harness: {
    readonly settled: ReadonlyArray<ThreadId>;
    readonly busyTerminals: Set<ThreadId>;
    readonly rejectNext: Set<ThreadId>;
    /** Resolves once the service handled the event and every sweep it started. */
    readonly publish: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    readonly finishRun: (
      threadId: ThreadId,
    ) => Effect.Effect<void, ProjectionStore.ProjectionStoreV2Error>;
    readonly nextSweep: Effect.Effect<void>;
  }) => Effect.Effect<
    void,
    ProjectionStore.ProjectionStoreV2Error,
    ProjectionStore.ProjectionStoreV2
  >,
) {
  const events = yield* Queue.unbounded<{
    readonly event: OrchestrationV2DomainEvent;
    readonly handled: Deferred.Deferred<void>;
  }>();
  const settled: Array<ThreadId> = [];
  const busyTerminals = new Set<ThreadId>();
  const rejectNext = new Set<ThreadId>();
  yield* Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const service = yield* ThreadSettlementService.make;
    yield* service.start();
    const publish = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
      const handled = yield* Deferred.make<void>();
      yield* Queue.offer(events, { event, handled });
      yield* Deferred.await(handled);
      yield* service.drain;
    });
    yield* body({
      settled,
      busyTerminals,
      rejectNext,
      publish,
      finishRun: Effect.fnUntraced(function* (threadId) {
        const run = (yield* store.getThreadProjection(threadId)).runs.at(-1)!;
        yield* publish({
          id: EventId.make(`event:finish:${run.id}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: old,
          payload: run,
        });
      }),
      nextSweep: TestClock.adjust("1 minute").pipe(Effect.andThen(service.drain)),
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      layerLaunchSettlement({
        settings,
        busyTerminals,
        events: Stream.fromQueue(events).pipe(
          Stream.flatMap(({ event, handled }) =>
            Stream.concat(
              Stream.succeed(event),
              Stream.fromEffectDrain(Deferred.succeed(handled, undefined)),
            ),
          ),
        ),
        dispatch: (command) =>
          Effect.suspend(() => {
            assert.equal(command.type, "thread.auto-settle");
            if (command.type !== "thread.auto-settle") return Effect.die("unexpected command");
            if (rejectNext.delete(command.threadId)) {
              return Effect.fail(
                new Orchestrator.OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                  cause: "The thread changed before automatic settlement.",
                }),
              );
            }
            settled.push(command.threadId);
            return Effect.succeed({ sequence: 1, storedEvents: [] });
          }),
      }),
    ),
  );
});

it.effect.each([
  { enabled: true, name: "on" },
  { enabled: false, name: "off" },
])("with the agent-launched setting $name, settles only launched threads that ask", ({ enabled }) =>
  launchSettlement(
    { sidebarAutoSettleAgentThreads: enabled },
    Effect.fnUntraced(function* ({ settled, finishRun }) {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const finished = Effect.fnUntraced(function* (
        name: string,
        overrides: Partial<OrchestrationV2AppThread>,
        status: OrchestrationV2Run["status"] = "completed",
      ) {
        const threadId = yield* createThread(name, overrides);
        yield* createRun(threadId, status);
        return threadId;
      });
      const follows = yield* finished("launched", launched);
      const optedIn = yield* finished("opted-in", { ...launched, settleWhenDone: true });
      const others = [
        yield* finished("opted-out", { ...launched, settleWhenDone: false }),
        yield* finished("from-user", { settleWhenDone: true }),
        yield* finished("moved-here", { ...launched, historyOrigin: "v1_import" }),
        yield* finished("workflow-step", {
          ...launched,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: ThreadId.make("thread:settlement:workflow-step"),
            workflowStep: true,
          },
        }),
        yield* finished("fork", {
          ...launched,
          lineage: {
            parentThreadId: follows,
            relationshipToParent: "fork",
            rootThreadId: follows,
          },
        }),
        yield* finished("pinned", { ...launched, pinnedAt: old }),
        yield* finished("never-auto-settle", { ...launched, autoSettleDisabledAt: old }),
        yield* finished("failed", launched, "failed"),
        yield* finished("interrupted", launched, "interrupted"),
      ];
      const asking = yield* finished("asking", launched);
      yield* store.apply({
        id: EventId.make("event:settlement:asking"),
        type: "runtime-request.updated",
        threadId: asking,
        occurredAt: old,
        payload: {
          id: RuntimeRequestId.make("request:settlement:asking"),
          nodeId: NodeId.make("node:settlement:asking"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "not_resumable", reason: "Process stopped" },
          createdAt: old,
          resolvedAt: null,
        },
      });
      for (const threadId of [...others, asking, optedIn, follows]) yield* finishRun(threadId);
      assert.deepEqual(settled, enabled ? [optedIn, follows] : [optedIn]);
    }),
  ),
);

it.effect("a launched thread with a queued run settles after that run, not before", () =>
  launchSettlement(
    {},
    Effect.fnUntraced(function* ({ settled, publish, finishRun }) {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* createThread("queued-launch", launched);
      yield* createRun(threadId);
      yield* createRun(threadId, "queued", 2);
      const [first, second] = (yield* store.getThreadProjection(threadId)).runs;
      const update = (run: OrchestrationV2Run, step: string) =>
        ({
          id: EventId.make(`event:queued-launch:${step}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: old,
          payload: run,
        }) satisfies OrchestrationV2DomainEvent;
      yield* publish(update(first!, "first"));
      assert.deepEqual(settled, []);

      const finished = {
        ...second!,
        status: "completed" as const,
        startedAt: old,
        completedAt: old,
      };
      yield* store.apply(update(finished, "second"));
      yield* finishRun(threadId);
      assert.deepEqual(settled, [threadId]);
    }),
  ),
);

it.effect("a finished launched thread settles once its background work or terminal ends", () =>
  launchSettlement(
    {},
    Effect.fnUntraced(function* (harness) {
      const { settled, busyTerminals, rejectNext, publish, finishRun, nextSweep } = harness;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const waiting = yield* createThread("awaits-work", launched);
      yield* createRun(waiting);
      const roster = (tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>, step: string) =>
        ({
          id: EventId.make(`event:awaits-work:${step}`),
          type: "provider-thread.updated",
          threadId: waiting,
          occurredAt: old,
          payload: {
            id: ProviderThreadId.make("provider-thread:awaits-work"),
            appThreadId: waiting,
            ownerNodeId: null,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId,
            providerSessionId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: old,
            updatedAt: old,
            pendingBackgroundTasks: [...tasks],
          },
        }) satisfies OrchestrationV2DomainEvent;
      yield* store.apply(roster([{ taskId: "build", kind: "command", awaited: true }], "started"));
      yield* finishRun(waiting);
      assert.deepEqual(settled, []);
      const ended = roster([], "ended");
      yield* store.apply(ended);
      yield* publish(ended);
      assert.deepEqual(settled, [waiting]);

      const terminal = yield* createThread("busy-terminal", launched);
      yield* createRun(terminal);
      busyTerminals.add(terminal);
      const raced = yield* createThread("raced", launched);
      yield* createRun(raced);
      rejectNext.add(raced);
      yield* finishRun(terminal);
      yield* finishRun(raced);
      assert.deepEqual(settled, [waiting]);
      busyTerminals.clear();
      yield* nextSweep;
      assert.deepEqual(new Set(settled), new Set([waiting, terminal, raced]));
      assert.equal(settled.length, 3);
    }),
  ),
);

it.effect("unpinning a launched thread after its run finished does not settle it", () =>
  launchSettlement(
    {},
    Effect.fnUntraced(function* ({ settled, finishRun, nextSweep }) {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* createThread("unpinned-later", { ...launched, pinnedAt: old });
      yield* createRun(threadId);
      yield* finishRun(threadId);
      yield* store.apply({
        id: EventId.make("event:unpinned-later"),
        type: "thread.unpinned",
        threadId,
        occurredAt: old,
        payload: { ...(yield* store.getThread(threadId)), pinnedAt: null },
      });
      yield* nextSweep;
      assert.deepEqual(settled, []);
    }),
  ),
);
