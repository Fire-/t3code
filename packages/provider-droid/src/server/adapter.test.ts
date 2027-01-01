import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { AgentFeedbackMode } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { T3_CODE_ORCHESTRATION_INSTRUCTIONS } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  AGENT_FEEDBACK_INSTRUCTIONS,
  buildRuntimeInstructions,
} from "@t3tools/provider-core/server/runtimeInstructions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { AgentScope, type AgentProcess, type AgentScopeShape } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { threadErrorSummary } from "@t3tools/shared/orchestrationV2ThreadError";

import { DROID_PROVIDER, DroidAdapterV2Driver, makeDroidAdapterV2 } from "./adapter.ts";
import {
  asRecord,
  captureLogs,
  compactTurn,
  completed,
  DROID_INSTANCE_ID,
  ensure,
  isTerminal,
  launchBackgroundTask,
  issueT3Mcp,
  layerTest,
  makeAdapter,
  makeProviderThread,
  MODEL,
  messageIdFor,
  methodsOf,
  openItems,
  openRuntime,
  PROVIDER_THREAD_ID,
  policy,
  requestsOf,
  runTurn,
  selection,
  SESSION_ID,
  sessionLastErrors,
  sessionStatuses,
  startTurn,
  terminals,
  THREAD_ID,
} from "./adapterHarness.testkit.ts";
import { DROID_PRESENTATION } from "./status.ts";
import {
  FAKE_DROID_DEFAULT_SETTINGS,
  makeFakeDroid,
  type FakeDroid,
  type FakeDroidSession,
} from "./fakeDroid.testkit.ts";
import { makeRpcMockAgent } from "./rpcMockAgent.testkit.ts";

const isResumeError = Schema.is(ProviderAdapter.ProviderAdapterResumeThreadError);

const AUTONOMY_BY_MODE = [
  ["approval-required", "off"],
  ["auto-accept-edits", "low"],
  ["auto", "medium"],
  ["full-access", "high"],
] as const satisfies ReadonlyArray<readonly [RuntimeMode, string]>;

/** Runs on the live clock; the timeout only fails a hung test. */
const live = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.timeout("30 seconds"), TestClock.withLive);

const EXPECTED_CAPABILITIES = {
  runtimePolicy: { enforcement: "native" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: true,
    canForkThread: true,
    canForkFromTurn: true,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: true,
    supportsSteeringByInterruptRestart: false,
    supportsNativeResume: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: false,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: true,
    emitsTodoList: true,
    emitsProposedPlan: true,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: true,
    providerRollbackReturnsSnapshot: true,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
} as const satisfies OrchestrationV2ProviderCapabilities;

describe("DroidAdapterV2", () => {
  describe("capabilities and registration", () => {
    it.effect(
      "[VAL-TURN-002][VAL-TURN-022][VAL-REQ-015][VAL-SUB-016] pins the capability object, with steering, structured questions, subagents, and app-owned queued messages on, and the four runtime modes",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const adapter = yield* makeAdapter(fake.spawner);
          assert.deepStrictEqual(yield* adapter.getCapabilities(), EXPECTED_CAPABILITIES);
          assert.strictEqual(adapter.driver, DROID_PROVIDER);
          assert.deepStrictEqual(
            [...DROID_PRESENTATION.supportedRuntimeModes],
            ["approval-required", "auto-accept-edits", "auto", "full-access"],
          );
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("[VAL-TURN-001] the adapter driver builds the adapter for a Droid instance", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeDroid();
        const adapter = yield* DroidAdapterV2Driver.create({
          instanceId: DROID_INSTANCE_ID,
          displayName: undefined,
          accentColor: undefined,
          enabled: true,
          environment: [],
          config: {
            enabled: true,
            binaryPath: "droid",
            customModels: [],
            privateModels: {},
            hideBuiltInSubagents: false,
          },
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner),
          Effect.provideService(HostProcess.Environment, {}),
        );
        assert.strictEqual(adapter.instanceId, DROID_INSTANCE_ID);
        assert.strictEqual(adapter.driver, DROID_PROVIDER);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
  });

  describe("agent scope", () => {
    it.effect(
      "spawns the command and args AgentScope.wrap returns, named droid for the thread",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const launches: Array<ChildProcess.StandardCommand> = [];
          const spawner = ChildProcessSpawner.make((command) => {
            if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected pipeline");
            launches.push(command);
            return fake.spawner.spawn(command);
          });
          const wrapped: Array<Parameters<AgentScopeShape["wrap"]>[0]> = [];
          let discoveryHolds = 0;
          const roots = new Map<number, AgentProcess>();
          const agentScope: AgentScopeShape = {
            ...AgentScope.defaultValue(),
            processes: {
              roots,
              register: (pid, agent, threadId) => {
                roots.set(pid, { agent, threadId, registeredAt: 0 });
                return () => roots.delete(pid);
              },
            },
            wrap: (input) =>
              Effect.sync(() => {
                wrapped.push(input);
                return {
                  command: "scope-launcher",
                  args: ["--unit", "droid-test.scope", "--", input.command, ...input.args],
                };
              }),
          };
          const adapter = yield* makeDroidAdapterV2({
            instanceId: DROID_INSTANCE_ID,
            settings: {
              enabled: true,
              binaryPath: "/opt/droid/bin/droid",
              customModels: [],
              privateModels: {},
              hideBuiltInSubagents: false,
            },
            environment: { PATH: "/opt/droid/bin" },
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(AgentScope, agentScope),
            Effect.provideService(ProviderHost.ProviderHost, {
              ...(yield* ProviderHost.ProviderHost),
              trackAgent: () => {
                discoveryHolds += 1;
                return () => {
                  discoveryHolds -= 1;
                };
              },
            }),
          );
          const sessionScope = yield* Scope.make();
          yield* adapter
            .openSession({
              threadId: THREAD_ID,
              providerSessionId: SESSION_ID,
              modelSelection: selection(),
              runtimePolicy: policy(),
            })
            .pipe(Scope.provide(sessionScope));

          assert.strictEqual(wrapped.length, 1);
          const [request] = wrapped;
          assert.strictEqual(request?.command, "/opt/droid/bin/droid");
          assert.strictEqual(request?.name, "droid");
          assert.strictEqual(request?.threadId, THREAD_ID);
          const tagged = { PATH: "/opt/droid/bin", T3CODE_THREAD_ID: THREAD_ID };
          assert.deepStrictEqual(request?.env, tagged);
          assert.deepStrictEqual(launches[0]?.options.env, tagged);
          assert.deepStrictEqual(
            [...roots],
            [[fake.current().pid, { agent: "droid", threadId: THREAD_ID, registeredAt: 0 }]],
          );
          assert.deepStrictEqual(request?.args.slice(0, 5), [
            "exec",
            "--input-format",
            "stream-jsonrpc",
            "--output-format",
            "stream-jsonrpc",
          ]);
          assert.strictEqual(launches.length, 1);
          assert.strictEqual(launches[0]?.command, "scope-launcher");
          assert.deepStrictEqual(launches[0]?.args, [
            "--unit",
            "droid-test.scope",
            "--",
            "/opt/droid/bin/droid",
            ...(request?.args ?? []),
          ]);

          assert.strictEqual(discoveryHolds, 1, "port discovery scans while Droid runs");

          yield* Scope.close(sessionScope, Exit.void);
          assert.strictEqual(roots.size, 0, "a closed session's pid names no thread");
          assert.strictEqual(discoveryHolds, 0);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
  });

  describe("new threads", () => {
    it.effect(
      "[VAL-TURN-003] ensureThread sends one initialize_session with explicit settings and keeps the row id",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const host = yield* ProviderHost.ProviderHost;
          const existing = yield* makeProviderThread();
          const thread = yield* opened.runtime.ensureThread({
            threadId: THREAD_ID,
            modelSelection: selection("high"),
            runtimePolicy: policy("approval-required"),
            existingProviderThread: existing,
          });

          assert.deepStrictEqual(methodsOf(fake), ["droid.initialize_session"]);
          assert.deepStrictEqual(requestsOf(fake, "droid.initialize_session")[0]?.params, {
            machineId: "default",
            cwd: host.paths.cwd,
            interactionMode: "auto",
            modelId: MODEL,
            reasoningEffort: "high",
            autonomyLevel: "off",
            systemPrompt: {
              type: "preset",
              preset: "droid",
              append: buildRuntimeInstructions({ harness: "Droid" }),
            },
          });
          assert.strictEqual(thread.id, PROVIDER_THREAD_ID);
          const sessionId = fake.current().sessionId();
          assert.isDefined(sessionId);
          assert.deepStrictEqual(thread.nativeThreadRef, {
            driver: DROID_PROVIDER,
            nativeId: sessionId,
            strength: "strong",
          });
          assert.strictEqual(thread.providerSessionId, SESSION_ID);
          assert.strictEqual(thread.status, "idle");
          const updated = yield* opened.takeEvent(
            (event) => event.type === "provider_thread.updated",
          );
          assert.isTrue(
            updated.type === "provider_thread.updated" &&
              updated.providerThread.nativeThreadRef?.nativeId === thread.nativeThreadRef?.nativeId,
          );
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-TURN-003] ensureThread without an existing row derives the provider thread id",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const thread = yield* opened.runtime.ensureThread({
            threadId: THREAD_ID,
            modelSelection: selection("high"),
            runtimePolicy: policy("approval-required"),
          });
          assert.strictEqual(thread.appThreadId, THREAD_ID);
          assert.strictEqual(thread.nativeThreadRef?.nativeId, fake.current().sessionId());
          assert.strictEqual(thread.driver, "droid");
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("[VAL-TURN-003] a model without an effort option sends no reasoningEffort", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeDroid();
        const opened = yield* openRuntime(fake);
        yield* ensure(opened, { effort: undefined });
        const params = requestsOf(fake, "droid.initialize_session")[0]?.params ?? {};
        assert.isFalse("reasoningEffort" in params);
        assert.strictEqual(params["interactionMode"], "auto");
        assert.strictEqual(params["modelId"], MODEL);
        assert.strictEqual(params["autonomyLevel"], "off");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("[VAL-TURN-003] plan interaction mode starts the session in spec mode", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeDroid();
        const opened = yield* openRuntime(fake, { interactionMode: "plan" });
        const existing = yield* makeProviderThread();
        yield* opened.runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: selection("high"),
          runtimePolicy: policy("approval-required", "plan"),
          existingProviderThread: existing,
        });
        const params = requestsOf(fake, "droid.initialize_session")[0]?.params ?? {};
        assert.strictEqual(params["interactionMode"], "spec");
        assert.strictEqual(params["specModeModelId"], MODEL);
        assert.strictEqual(params["specModeReasoningEffort"], "high");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-TURN-003] a failed initialize_session fails ensureThread with its typed error",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid({
            overrides: {
              "droid.initialize_session": () => ({ error: { code: -32603, message: "no" } }),
            },
          });
          const opened = yield* openRuntime(fake);
          const existing = yield* makeProviderThread();
          const exit = yield* opened.runtime
            .ensureThread({
              threadId: THREAD_ID,
              modelSelection: selection("high"),
              runtimePolicy: policy(),
              existingProviderThread: existing,
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(exit));
          const error = Exit.isFailure(exit) ? exit.cause : undefined;
          assert.include(JSON.stringify(error), "ProviderAdapterEnsureThreadError");
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect.each(AUTONOMY_BY_MODE)(
      "[VAL-AUTO-001] initialize_session for %s sends autonomyLevel %s",
      ([runtimeMode, autonomyLevel]) =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake, { runtimeMode });
          yield* ensure(opened, { runtimeMode });
          assert.strictEqual(
            requestsOf(fake, "droid.initialize_session")[0]?.params["autonomyLevel"],
            autonomyLevel,
          );
          assert.strictEqual(requestsOf(fake, "droid.initialize_session").length, 1);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
  });

  describe("resume", () => {
    const stored = {
      "stored-session": {
        settings: { ...FAKE_DROID_DEFAULT_SETTINGS, autonomyLevel: "high" },
        messages: [],
      },
    };

    it.effect.each(AUTONOMY_BY_MODE)(
      "[VAL-TURN-004][VAL-AUTO-003] resume loads the stored session, then one settings frame precedes the turn (%s)",
      ([runtimeMode, autonomyLevel]) =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid({ sessions: stored });
          const opened = yield* openRuntime(fake, { runtimeMode });
          const row = yield* makeProviderThread("stored-session");
          const resumed = yield* opened.runtime.resumeThread({
            providerThread: row,
            threadId: THREAD_ID,
            modelSelection: selection("high"),
            runtimePolicy: policy(runtimeMode),
          });
          assert.deepStrictEqual(methodsOf(fake), ["droid.load_session"]);
          assert.deepStrictEqual(requestsOf(fake, "droid.load_session")[0]?.params, {
            sessionId: "stored-session",
            loadAllMessages: true,
          });
          assert.strictEqual(resumed.id, row.id);
          assert.strictEqual(resumed.nativeThreadRef?.nativeId, "stored-session");

          yield* startTurn(opened.runtime, resumed, { runtimeMode });
          assert.deepStrictEqual(methodsOf(fake), [
            "droid.load_session",
            "droid.update_session_settings",
            "droid.add_user_message",
          ]);
          assert.deepStrictEqual(requestsOf(fake, "droid.update_session_settings")[0]?.params, {
            interactionMode: "auto",
            autonomyLevel,
            modelId: MODEL,
            reasoningEffort: "high",
          });
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("[VAL-TURN-004] resume is a no-op when the process is already on that session", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeDroid({ sessions: stored });
        const opened = yield* openRuntime(fake);
        const row = yield* makeProviderThread("stored-session");
        const first = yield* opened.runtime.resumeThread({ providerThread: row });
        const second = yield* opened.runtime.resumeThread({ providerThread: first });
        assert.deepStrictEqual(methodsOf(fake), ["droid.load_session"]);
        assert.strictEqual(second.id, first.id);
        assert.deepStrictEqual(second.nativeThreadRef, first.nativeThreadRef);
        assert.strictEqual(second.updatedAt, first.updatedAt);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("[VAL-TURN-004] openSession with a stored thread id does not start a session", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeDroid({ sessions: stored });
        const opened = yield* openRuntime(fake);
        yield* opened.runtime.resumeThread({
          providerThread: yield* makeProviderThread("stored-session"),
        });
        assert.notInclude(methodsOf(fake), "droid.initialize_session");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-TURN-005] -32004 fails with ProviderAdapterResumeThreadError and logs the full message",
      () =>
        Effect.gen(function* () {
          const logs = captureLogs();
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const row = yield* makeProviderThread("missing-session");
          const exit = yield* opened.runtime
            .resumeThread({ providerThread: row })
            .pipe(Effect.exit, logs.provide);
          assert.isTrue(Exit.isFailure(exit));
          if (!Exit.isFailure(exit)) return;
          const failure = exit.cause.reasons.flatMap((reason) =>
            reason._tag === "Fail" ? [reason.error] : [],
          )[0];
          assert.isTrue(isResumeError(failure));
          if (!isResumeError(failure)) return;
          assert.strictEqual(failure.driver, "droid");
          assert.strictEqual(failure.providerThreadId, row.id);
          assert.strictEqual(failure.providerSessionId, SESSION_ID);
          assert.notInclude(methodsOf(fake), "droid.initialize_session");
          assert.isTrue(
            logs.entries.some(
              (entry) => entry.level === "Warn" && entry.text.includes("Session not found"),
            ),
            "the full Droid message reaches the log",
          );
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("[VAL-TURN-005] any other load failure also fails with the typed resume error", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeDroid({
          sessions: stored,
          overrides: { "droid.load_session": () => ({ error: { code: -32603, message: "boom" } }) },
        });
        const opened = yield* openRuntime(fake);
        const exit = yield* opened.runtime
          .resumeThread({ providerThread: yield* makeProviderThread("stored-session") })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(exit));
        assert.include(JSON.stringify(exit), "ProviderAdapterResumeThreadError");
        assert.notInclude(methodsOf(fake), "droid.initialize_session");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-TURN-005] after a failed resume, ensureThread with no native ref initializes a session",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const row = yield* makeProviderThread("missing-session");
          yield* opened.runtime.resumeThread({ providerThread: row }).pipe(Effect.exit);
          const replacement = yield* opened.runtime.ensureThread({
            threadId: THREAD_ID,
            modelSelection: selection("high"),
            runtimePolicy: policy(),
            existingProviderThread: { ...row, nativeThreadRef: null },
          });
          assert.strictEqual(replacement.id, row.id);
          assert.notStrictEqual(replacement.nativeThreadRef?.nativeId, "missing-session");
          assert.deepStrictEqual(methodsOf(fake), [
            "droid.load_session",
            "droid.initialize_session",
          ]);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "a load_session that times out stops the process, so its late answer cannot move Droid off the thread's session",
      () =>
        Effect.gen(function* () {
          const loadSent = yield* Deferred.make<void>();
          const fake = yield* makeFakeDroid({
            sessions: stored,
            overrides: {
              "droid.load_session": () => {
                Deferred.doneUnsafe(loadSent, Exit.void);
                return "silent";
              },
            },
          });
          yield* fake.deliverGroupSignals;
          const opened = yield* openRuntime(fake);
          const row = yield* makeProviderThread("stored-session");
          const resuming = yield* opened.runtime
            .resumeThread({ providerThread: row })
            .pipe(Effect.exit, Effect.forkScoped);
          yield* Deferred.await(loadSent);
          yield* TestClock.adjust("5 minutes");
          assert.isTrue(Exit.isFailure(yield* Fiber.join(resuming)));
          assert.isNotEmpty(fake.current().signals(), "the process was stopped");

          // T3 falls back to a fresh session after a failed resume; this process must not get it.
          const fallback = yield* opened.runtime
            .ensureThread({
              threadId: THREAD_ID,
              modelSelection: selection("high"),
              runtimePolicy: policy(),
              existingProviderThread: { ...row, nativeThreadRef: null },
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(fallback));
          assert.deepStrictEqual(methodsOf(fake), ["droid.load_session"]);
          yield* Deferred.await(opened.streamEnded);
          assert.strictEqual(sessionStatuses(opened.all).at(-1), "stopped");
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("an initialize_session that times out stops the process too", () =>
      Effect.gen(function* () {
        const initializeSent = yield* Deferred.make<void>();
        const fake = yield* makeFakeDroid({
          overrides: {
            "droid.initialize_session": () => {
              Deferred.doneUnsafe(initializeSent, Exit.void);
              return "silent";
            },
          },
        });
        yield* fake.deliverGroupSignals;
        const opened = yield* openRuntime(fake);
        const ensuring = yield* ensure(opened).pipe(Effect.exit, Effect.forkScoped);
        yield* Deferred.await(initializeSent);
        yield* TestClock.adjust("5 minutes");
        assert.isTrue(Exit.isFailure(yield* Fiber.join(ensuring)));
        assert.isNotEmpty(fake.current().signals(), "the process was stopped");
        yield* Deferred.await(opened.streamEnded);
        assert.strictEqual(sessionStatuses(opened.all).at(-1), "stopped");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
  });

  describe("T3 MCP server", () => {
    it.effect("a new session gets the thread's T3 server and the orchestration instructions", () =>
      Effect.gen(function* () {
        const mcpServers = yield* issueT3Mcp();
        const fake = yield* makeFakeDroid();
        const opened = yield* openRuntime(fake);
        yield* ensure(opened);

        const params = requestsOf(fake, "droid.initialize_session")[0]?.params ?? {};
        assert.deepStrictEqual(params["mcpServers"], mcpServers);
        const systemPrompt = asRecord(params["systemPrompt"]);
        assert.strictEqual(systemPrompt["preset"], "droid");
        const append = String(systemPrompt["append"]);
        assert.isTrue(append.startsWith(buildRuntimeInstructions({ harness: "Droid" })));
        assert.include(append, T3_CODE_ORCHESTRATION_INSTRUCTIONS);
        assert.include(append, "`t3-code__delegate_task`");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "sends the feedback mode's line once per session, on change, and after compaction",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          const sentText = () => requestsOf(fake, "droid.add_user_message").at(-1)?.params["text"];
          const withLine = (mode: "on-request" | "auto") =>
            `Hi\n\n<system-reminder>${AGENT_FEEDBACK_INSTRUCTIONS[mode]}</system-reminder>`;
          const turn = (runOrdinal: number, agentFeedback: AgentFeedbackMode) =>
            runTurn(opened, fake, thread, { runOrdinal, agentFeedback, text: "Hi" });

          yield* turn(1, "auto");
          assert.strictEqual(sentText(), "Hi", "no T3 tools, so no t3_feedback to name");

          yield* issueT3Mcp();
          yield* turn(2, "on-request");
          assert.strictEqual(sentText(), withLine("on-request"));
          yield* turn(3, "on-request");
          assert.strictEqual(sentText(), "Hi");
          yield* turn(4, "auto");
          assert.strictEqual(sentText(), withLine("auto"));
          yield* turn(5, "off");
          assert.strictEqual(sentText(), "Hi");

          yield* compactTurn(opened.runtime, thread, { runOrdinal: 6 });
          yield* opened.takeEvent(isTerminal);
          yield* turn(7, "auto");
          assert.strictEqual(sentText(), withLine("auto"));

          // Droid also compacts on its own, inside a turn.
          yield* startTurn(opened.runtime, thread, {
            runOrdinal: 8,
            agentFeedback: "auto",
            text: "Hi",
          });
          assert.strictEqual(sentText(), "Hi");
          yield* fake
            .current()
            .emit({ type: "session_compacted", summaryId: "s", removedCount: 1 });
          yield* fake.current().emit(completed(8));
          yield* opened.takeEvent(isTerminal);
          yield* turn(9, "auto");
          assert.strictEqual(sentText(), withLine("auto"));
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
    it.effect("resume passes the T3 server, which Droid does not keep with the session", () =>
      Effect.gen(function* () {
        const mcpServers = yield* issueT3Mcp();
        const fake = yield* makeFakeDroid({
          sessions: {
            "stored-session": { settings: FAKE_DROID_DEFAULT_SETTINGS, messages: [] },
          },
        });
        const opened = yield* openRuntime(fake);
        yield* opened.runtime.resumeThread({
          providerThread: yield* makeProviderThread("stored-session"),
          threadId: THREAD_ID,
          modelSelection: selection("high"),
          runtimePolicy: policy(),
        });
        assert.deepStrictEqual(requestsOf(fake, "droid.load_session")[0]?.params, {
          sessionId: "stored-session",
          loadAllMessages: true,
          mcpServers,
        });
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
    it.effect.each([
      { client: "asked to connect and never listed the tools", asks: true, wait: 12_000 },
      { client: "never asked to connect", asks: false, wait: 60_000 },
    ])("a Droid that $client gets one new process before its next turn", ({ asks, wait }) => {
      const logs = captureLogs();
      return logs.provide(
        Effect.gen(function* () {
          let connection: { initializedAt?: number; toolsListedAt?: number } = {};
          const mcpServers = yield* issueT3Mcp(
            THREAD_ID,
            "test-token",
            Effect.sync(() => connection),
          );
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          const connect = Effect.gen(function* () {
            connection = asks ? { initializedAt: yield* Clock.currentTimeMillis } : {};
          });
          yield* connect;

          yield* TestClock.adjust(wait - 1);
          yield* runTurn(opened, fake, thread, { runOrdinal: 1 });
          assert.lengthOf(fake.processes(), 1, "Droid may still connect");
          yield* TestClock.adjust(1);
          yield* runTurn(opened, fake, thread, { runOrdinal: 2 });
          assert.lengthOf(fake.processes(), 2);
          assert.deepStrictEqual(methodsOf(fake), [
            "droid.load_session",
            "droid.update_session_settings",
            "droid.add_user_message",
          ]);
          assert.deepStrictEqual(
            requestsOf(fake, "droid.load_session")[0]?.params["mcpServers"],
            mcpServers,
          );

          // The new process fails the same way, and is left alone with one more warning.
          yield* connect;
          yield* TestClock.adjust(wait);
          yield* runTurn(opened, fake, thread, { runOrdinal: 3 });
          yield* runTurn(opened, fake, thread, { runOrdinal: 4 });
          assert.lengthOf(fake.processes(), 2);
          const warned = (text: string) =>
            logs.entries.filter((entry) => entry.level === "Warn" && entry.text.includes(text));
          assert.lengthOf(warned("gets a new Droid process"), 1);
          assert.lengthOf(warned("still has no T3 tools after one restart attempt"), 1);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
      );
    });
    /** A T3 credential whose Droid has reached the MCP server as far as `connection` says. */
    const issueWatchedT3Mcp = Effect.fnUntraced(function* () {
      const t3: { connection: { initializedAt?: number; toolsListedAt?: number } } = {
        connection: {},
      };
      yield* issueT3Mcp(
        THREAD_ID,
        "test-token",
        Effect.sync(() => t3.connection),
      );
      return t3;
    });

    it.effect("keeps a Droid without T3's tools while a server it started is running", () =>
      Effect.gen(function* () {
        yield* issueWatchedT3Mcp();
        let server: "unknown" | "running" | "none" = "unknown";
        const fake = yield* makeFakeDroid();
        const opened = yield* openRuntime(fake).pipe(
          Effect.provideService(ProviderHost.ProviderHost, {
            ...(yield* ProviderHost.ProviderHost),
            hasAgentServerForThreads: (threadIds) =>
              server === "unknown"
                ? Effect.die(new Error("port scan failed"))
                : Effect.succeed(server === "running" && threadIds.has(THREAD_ID)),
          }),
        );
        const thread = yield* ensure(opened);
        yield* TestClock.adjust("1 minute");
        yield* runTurn(opened, fake, thread, { runOrdinal: 1 });
        server = "running";
        yield* runTurn(opened, fake, thread, { runOrdinal: 2 });
        assert.lengthOf(fake.processes(), 1);

        server = "none";
        yield* runTurn(opened, fake, thread, { runOrdinal: 3 });
        assert.lengthOf(fake.processes(), 2);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("a failed reload leaves the turn on the old process", () => {
      const logs = captureLogs();
      return logs.provide(
        Effect.gen(function* () {
          const t3 = yield* issueWatchedT3Mcp();
          let reloadedAt = 0;
          const fake = yield* makeFakeDroid({
            overrides: {
              "droid.load_session": () => {
                // The replacement shares the credential, so its listing shows for the old one too.
                t3.connection = { initializedAt: reloadedAt, toolsListedAt: reloadedAt };
                return { error: { code: -32603, message: "no memory" } };
              },
            },
          });
          yield* fake.deliverGroupSignals;
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          yield* TestClock.adjust("1 minute");
          reloadedAt = yield* Clock.currentTimeMillis;

          yield* startTurn(opened.runtime, thread, { runOrdinal: 1 });
          const [first, second] = fake.processes();
          assert.isFalse(second?.isAlive());
          yield* first!.emit(completed(1));
          yield* opened.takeEvent(isTerminal);
          assert.strictEqual(first!.methods().at(-1), "droid.add_user_message");
          assert.notInclude(sessionStatuses(opened.all), "error");
          yield* startTurn(opened.runtime, thread, { runOrdinal: 2 });
          yield* first!.emit(completed(2));
          yield* opened.takeEvent(isTerminal);
          assert.lengthOf(fake.processes(), 2);
          const logged = (text: string) =>
            logs.entries.filter((entry) => entry.text.includes(text));
          assert.lengthOf(logged("could not reload the session"), 1);
          assert.lengthOf(logged("still has no T3 tools after one restart attempt"), 1);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
      );
    });

    it.effect("Stop ends a reload that hangs, and the next turn tries again", () =>
      Effect.gen(function* () {
        const t3 = yield* issueWatchedT3Mcp();
        const loading = yield* Deferred.make<void>();
        let loads = 0;
        let reloadedAt = 0;
        const fake = yield* makeFakeDroid({
          overrides: {
            "droid.load_session": () => {
              if (++loads > 1) return undefined;
              t3.connection = { initializedAt: reloadedAt, toolsListedAt: reloadedAt };
              Deferred.doneUnsafe(loading, Effect.void);
              return "silent";
            },
          },
        });
        yield* fake.deliverGroupSignals;
        const opened = yield* openRuntime(fake);
        const thread = yield* ensure(opened);
        yield* TestClock.adjust("1 minute");
        reloadedAt = yield* Clock.currentTimeMillis;

        const starting = yield* startTurn(opened.runtime, thread, { runOrdinal: 1 }).pipe(
          Effect.forkScoped,
        );
        yield* Deferred.await(loading);
        yield* Fiber.interrupt(starting);
        const [first, second] = fake.processes();
        assert.isFalse(second?.isAlive());
        assert.isTrue(first?.isAlive());

        yield* runTurn(opened, fake, thread, { runOrdinal: 2 });
        assert.lengthOf(fake.processes(), 3);
        assert.isFalse(first?.isAlive());
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("a listing from before this process got the credential does not count", () =>
      Effect.gen(function* () {
        const t3 = yield* issueWatchedT3Mcp();
        const earlier = yield* Clock.currentTimeMillis;
        t3.connection = { initializedAt: earlier, toolsListedAt: earlier };
        yield* TestClock.adjust(1);
        const fake = yield* makeFakeDroid();
        const opened = yield* openRuntime(fake);
        const thread = yield* ensure(opened);
        yield* TestClock.adjust("1 minute");
        yield* runTurn(opened, fake, thread);
        assert.lengthOf(fake.processes(), 2);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("restarts again when the tools are lost after a restart that got them", () =>
      Effect.gen(function* () {
        const t3 = yield* issueWatchedT3Mcp();
        const fake = yield* makeFakeDroid();
        const opened = yield* openRuntime(fake);
        const thread = yield* ensure(opened);
        yield* TestClock.adjust("1 minute");
        yield* runTurn(opened, fake, thread, { runOrdinal: 1 });
        const listed = yield* Clock.currentTimeMillis;
        t3.connection = { initializedAt: listed, toolsListedAt: listed };
        yield* runTurn(opened, fake, thread, { runOrdinal: 2 });
        assert.lengthOf(fake.processes(), 2);

        // A credential reissued for the session starts over with nothing listed.
        t3.connection = {};
        yield* TestClock.adjust("1 minute");
        yield* runTurn(opened, fake, thread, { runOrdinal: 3 });
        assert.lengthOf(fake.processes(), 3);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("does not restart for T3's tools while a background subagent runs", () =>
      Effect.gen(function* () {
        yield* issueWatchedT3Mcp();
        const fake = yield* makeFakeDroid();
        const opened = yield* openRuntime(fake);
        const thread = yield* ensure(opened);
        yield* startTurn(opened.runtime, thread, { runOrdinal: 1 });
        yield* launchBackgroundTask(fake.current());
        yield* fake.current().emit(completed(1));
        yield* opened.takeEvent(isTerminal);
        assert.isTrue(yield* opened.runtime.hasPendingBackgroundWork!);
        yield* TestClock.adjust("1 minute");
        yield* runTurn(opened, fake, thread, { runOrdinal: 2 });
        assert.lengthOf(fake.processes(), 1);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("counts Droid's silence from its answer, not from the request", () =>
      Effect.gen(function* () {
        yield* issueWatchedT3Mcp();
        const asked = yield* Deferred.make<void>();
        const answer = yield* Deferred.make<void>();
        const fake = yield* makeFakeDroid({
          overrides: {
            "droid.initialize_session": () => {
              Deferred.doneUnsafe(asked, Effect.void);
              return { after: Deferred.await(answer) };
            },
          },
        });
        const opened = yield* openRuntime(fake);
        const ensuring = yield* ensure(opened).pipe(Effect.forkScoped);
        yield* Deferred.await(asked);
        yield* TestClock.adjust("30 seconds");
        yield* Deferred.succeed(answer, undefined);
        const thread = yield* Fiber.join(ensuring);

        yield* TestClock.adjust(60_000 - 1);
        yield* runTurn(opened, fake, thread, { runOrdinal: 1 });
        assert.lengthOf(fake.processes(), 1);
        yield* TestClock.adjust(1);
        yield* runTurn(opened, fake, thread, { runOrdinal: 2 });
        assert.lengthOf(fake.processes(), 2);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
    it.effect("counts a replacement's silence from its answer to the reload", () => {
      const logs = captureLogs();
      return logs.provide(
        Effect.gen(function* () {
          yield* issueWatchedT3Mcp();
          const asked = yield* Deferred.make<void>();
          const answer = yield* Deferred.make<void>();
          const fake = yield* makeFakeDroid({
            overrides: {
              "droid.load_session": () => {
                Deferred.doneUnsafe(asked, Effect.void);
                return { after: Deferred.await(answer) };
              },
            },
          });
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          yield* TestClock.adjust("1 minute");
          const starting = yield* startTurn(opened.runtime, thread, { runOrdinal: 1 }).pipe(
            Effect.forkScoped,
          );
          yield* Deferred.await(asked);
          yield* TestClock.adjust("30 seconds");
          yield* Deferred.succeed(answer, undefined);
          yield* Fiber.join(starting);
          yield* fake.current().emit(completed(1));
          yield* opened.takeEvent(isTerminal);
          const gaveUp = () =>
            logs.entries.filter((entry) => entry.text.includes("after one restart attempt"));

          yield* TestClock.adjust(60_000 - 1);
          yield* runTurn(opened, fake, thread, { runOrdinal: 2 });
          assert.lengthOf(gaveUp(), 0);
          yield* TestClock.adjust(1);
          yield* runTurn(opened, fake, thread, { runOrdinal: 3 });
          assert.lengthOf(gaveUp(), 1);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
      );
    });
    it.effect("a Droid that listed T3's tools keeps its process", () =>
      Effect.gen(function* () {
        let connection: { initializedAt?: number; toolsListedAt?: number } = {};
        yield* issueT3Mcp(
          THREAD_ID,
          "test-token",
          Effect.sync(() => connection),
        );
        const fake = yield* makeFakeDroid();
        const opened = yield* openRuntime(fake);
        const thread = yield* ensure(opened);
        const at = yield* Clock.currentTimeMillis;
        connection = { initializedAt: at, toolsListedAt: at };
        yield* TestClock.adjust("1 hour");
        yield* runTurn(opened, fake, thread);
        assert.lengthOf(fake.processes(), 1);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
  });

  describe("turn identity and wire sequence", () => {
    it.effect(
      "[VAL-TURN-006] add_user_message carries the message id, and only a matching completion ends the turn",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          yield* startTurn(opened.runtime, thread, { text: "Say hi" });

          assert.deepStrictEqual(methodsOf(fake), [
            "droid.initialize_session",
            "droid.add_user_message",
          ]);
          assert.deepStrictEqual(requestsOf(fake, "droid.add_user_message")[0]?.params, {
            text: "Say hi",
            messageId: messageIdFor(1),
          });
          const started = yield* opened.takeEvent(
            (event) =>
              event.type === "provider_turn.updated" && event.providerTurn.status === "running",
          );
          assert.isTrue(
            started.type === "provider_turn.updated" &&
              started.providerTurn.nativeTurnRef?.nativeId === messageIdFor(1) &&
              started.providerTurn.nativeTurnRef.strength === "strong" &&
              started.providerTurn.nativeTurnRef.driver === "droid",
          );

          const process = fake.current();
          yield* process.emit({
            type: "agent_turn_completed",
            reason: "completed",
            turnId: "someone-elses-turn",
          });
          yield* process.settle;
          assert.deepStrictEqual(terminals(opened.all), []);

          yield* process.emit(completed(1));
          const terminal = yield* opened.takeEvent(isTerminal);
          assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-TURN-006] the provider turn row ends completed with the turn's token usage",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          yield* runTurn(opened, fake, thread);
          const final = opened.all.findLast(
            (event) =>
              event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
          );
          assert.isDefined(final);
          assert.isTrue(
            final?.type === "provider_turn.updated" &&
              final.providerTurn.completedAt !== null &&
              final.providerTurn.turnTokenUsage?.usageStatus !== undefined,
          );
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("[VAL-STATUS-009] a turn with token counts publishes the thread's contextUsage", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeDroid();
        const opened = yield* openRuntime(fake);
        const thread = yield* ensure(opened);
        yield* runTurn(opened, fake, thread);
        const withUsage = opened.all.findLast(
          (event) =>
            event.type === "provider_thread.updated" && event.providerThread.contextUsage !== null,
        );
        assert.isTrue(
          withUsage?.type === "provider_thread.updated" &&
            (withUsage.providerThread.contextUsage?.usedTokens ?? 0) > 0,
          "the presentation's reportsContextWindow is backed by a published contextUsage",
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    describe("context window", () => {
      const LIMITS: Readonly<Record<string, number>> = { [MODEL]: 872_000, "gpt-6-sol": 922_000 };
      /**
       * Answers `get_context_stats` the way Droid does: the window of the model the session holds.
       * `get_context_breakdown`'s `contextBudget` is the compaction limit, 250k by default.
       */
      const fakeWithContextStats = (sessions?: Record<string, FakeDroidSession>) =>
        Effect.gen(function* () {
          const heldModel = () => {
            const model = fake.current().settings()?.["modelId"];
            return typeof model === "string" && LIMITS[model] !== undefined ? model : undefined;
          };
          const fake: FakeDroid = yield* makeFakeDroid({
            ...(sessions === undefined ? {} : { sessions }),
            overrides: {
              "droid.get_context_stats": () => {
                const model = heldModel();
                const limit = model === undefined ? undefined : LIMITS[model];
                return limit === undefined
                  ? undefined
                  : {
                      result: {
                        used: 1_000,
                        remaining: limit - 1_000,
                        limit,
                        accuracy: "estimated",
                        updatedAt: "2026-10-26T00:00:00.000Z",
                      },
                    };
              },
              "droid.get_context_breakdown": () => {
                const model = heldModel();
                return model === undefined
                  ? undefined
                  : {
                      result: {
                        modelId: model,
                        modelDisplayName: model,
                        contextBudget: 250_000,
                        usedTokens: 1_000,
                        freeTokens: 249_000,
                        categories: [],
                        skills: [],
                        mcpServers: [],
                        droids: [],
                      },
                    };
              },
            },
          });
          return fake;
        });
      const latestUsage = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) => {
        const latest = events.findLast(
          (event) =>
            event.type === "provider_thread.updated" && event.providerThread.contextUsage !== null,
        );
        return latest?.type === "provider_thread.updated"
          ? latest.providerThread.contextUsage
          : undefined;
      };
      const usageWindow = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) =>
        latestUsage(events)?.maxTokens;

      it.effect("a new session knows its model's window, and its usage carries it", () =>
        Effect.gen(function* () {
          const fake = yield* fakeWithContextStats();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          assert.strictEqual(opened.runtime.getModelContextWindow?.(selection()), 872_000);
          yield* runTurn(opened, fake, thread);
          assert.strictEqual(usageWindow(opened.all), 872_000);
          assert.strictEqual(latestUsage(opened.all)?.autoCompactThreshold, 250_000);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
      );

      it.effect("a resumed session knows its model's window before its first turn", () =>
        Effect.gen(function* () {
          const fake = yield* fakeWithContextStats({
            "stored-session": { settings: FAKE_DROID_DEFAULT_SETTINGS, messages: [] },
          });
          const opened = yield* openRuntime(fake);
          yield* opened.runtime.resumeThread({
            providerThread: yield* makeProviderThread("stored-session"),
            threadId: THREAD_ID,
            modelSelection: selection("high"),
            runtimePolicy: policy(),
          });
          assert.strictEqual(opened.runtime.getModelContextWindow?.(selection("high")), 872_000);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
      );

      it.effect("a turn on another model learns that model's window", () =>
        Effect.gen(function* () {
          const fake = yield* fakeWithContextStats();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          assert.isUndefined(opened.runtime.getModelContextWindow?.(selection(null, "gpt-6-sol")));
          yield* runTurn(opened, fake, thread, { model: "gpt-6-sol", effort: undefined });
          assert.strictEqual(
            opened.runtime.getModelContextWindow?.(selection(null, "gpt-6-sol")),
            922_000,
          );
          assert.strictEqual(usageWindow(opened.all), 922_000);
          assert.strictEqual(opened.runtime.getModelContextWindow?.(selection()), 872_000);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
      );
    });

    it.effect("[VAL-TURN-006] a turn already running rejects another start", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeDroid();
        const opened = yield* openRuntime(fake);
        const thread = yield* ensure(opened);
        yield* startTurn(opened.runtime, thread);
        const second = yield* startTurn(opened.runtime, thread, { runOrdinal: 2 }).pipe(
          Effect.exit,
        );
        assert.isTrue(Exit.isFailure(second));
        assert.include(JSON.stringify(second), "ProviderAdapterTurnStartError");
        assert.strictEqual(requestsOf(fake, "droid.add_user_message").length, 1);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-TURN-006] a turn before any thread is registered fails with the typed start error",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const row = yield* makeProviderThread("never-registered");
          const exit = yield* startTurn(opened.runtime, row).pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(exit));
          assert.include(JSON.stringify(exit), "ProviderAdapterTurnStartError");
          assert.deepStrictEqual(methodsOf(fake), []);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("[VAL-TURN-006] images travel as base64 and every attachment as its saved path", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const host = yield* ProviderHost.ProviderHost;
        const image = {
          type: "image",
          id: "image-1",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 3,
        } satisfies ChatAttachment;
        const note = {
          type: "file",
          id: "note-1",
          name: "note.txt",
          mimeType: "text/plain",
          sizeBytes: 5,
        } satisfies ChatAttachment;
        const pictureFile = {
          type: "file",
          id: "picture-file-1",
          name: "full.png",
          mimeType: "image/png",
          sizeBytes: 3,
        } satisfies ChatAttachment;
        for (const id of ["image-1", "picture-file-1"]) {
          yield* fs.writeFile(path.join(host.paths.attachmentsDir, id), new Uint8Array([1, 2, 3]));
        }
        const fake = yield* makeFakeDroid();
        const opened = yield* openRuntime(fake);
        const thread = yield* ensure(opened);
        yield* startTurn(opened.runtime, thread, {
          text: "Look",
          attachments: [image, note, pictureFile],
        });
        const params = requestsOf(fake, "droid.add_user_message")[0]?.params ?? {};
        assert.deepStrictEqual(params["images"], [
          { type: "base64", data: "AQID", mediaType: "image/png" },
        ]);
        assert.strictEqual(
          params["text"],
          [
            "Look",
            `[Attached image "shot.png" is saved at: ${path.join(host.paths.attachmentsDir, "image-1")}]`,
            `[Attached file "note.txt" is saved at: ${path.join(host.paths.attachmentsDir, "note-1")}]`,
            `[Attached file "full.png" is saved at: ${path.join(host.paths.attachmentsDir, "picture-file-1")}]`,
          ].join("\n\n"),
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    const sipsThroughHost = (fake: {
      readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    }) =>
      Effect.map(ChildProcessSpawner.ChildProcessSpawner, (real) =>
        ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) && command.command === "/usr/bin/sips"
            ? real.spawn(command)
            : fake.spawner.spawn(command),
        ),
      );
    const webpAttachment = {
      type: "image",
      id: "image-webp",
      name: "still.webp",
      mimeType: "image/webp",
      sizeBytes: 52,
    } satisfies ChatAttachment;

    // oxlint-disable-next-line t3code/no-global-process-runtime -- the skip is decided before any Effect runs
    it.effect.skipIf(process.platform !== "darwin")(
      "a WebP image travels as PNG, since Droid cannot decode WebP",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const host = yield* ProviderHost.ProviderHost;
          const saved = path.join(host.paths.attachmentsDir, "image-webp");
          yield* fs.writeFile(
            saved,
            Buffer.from(
              "UklGRiwAAABXRUJQVlA4TB8AAAAvAUAAAB8gEEjeHzqN+RcQFPwf3fxHZA/gBgwR/Q8BAA==",
              "base64",
            ),
          );
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake, { spawner: yield* sipsThroughHost(fake) });
          const thread = yield* ensure(opened);
          yield* startTurn(opened.runtime, thread, { text: "Look", attachments: [webpAttachment] });
          const params = requestsOf(fake, "droid.add_user_message")[0]?.params ?? {};
          const images = params["images"] as ReadonlyArray<Record<string, string>>;
          assert.strictEqual(images.length, 1);
          assert.strictEqual(images[0]?.["mediaType"], "image/png");
          assert.deepStrictEqual(
            [...Buffer.from(images[0]?.["data"] ?? "", "base64").subarray(0, 4)],
            [0x89, 0x50, 0x4e, 0x47],
          );
          assert.include(String(params["text"]), saved);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("an image that cannot be converted goes by its path only, and the turn runs", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const host = yield* ProviderHost.ProviderHost;
        const saved = path.join(host.paths.attachmentsDir, "image-webp");
        yield* fs.writeFile(
          saved,
          new TextEncoder().encode("RIFF\u0004\u0000\u0000\u0000WEBPjunk"),
        );
        const fake = yield* makeFakeDroid();
        const opened = yield* openRuntime(fake, { spawner: yield* sipsThroughHost(fake) });
        const thread = yield* ensure(opened);
        yield* startTurn(opened.runtime, thread, { text: "Look", attachments: [webpAttachment] });
        const params = requestsOf(fake, "droid.add_user_message")[0]?.params ?? {};
        assert.deepStrictEqual(params["images"] ?? [], []);
        assert.strictEqual(
          params["text"],
          [
            "Look",
            `[Attached image "still.webp" is saved at: ${saved}]`,
            '[Image "still.webp" could not be attached inline; read it from its saved path above.]',
          ].join("\n\n"),
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
  });

  describe("autonomy", () => {
    it.effect(
      "[VAL-AUTO-004] a turn in a different runtime mode sends one settings frame with the new level first",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          yield* runTurn(opened, fake, thread, { runtimeMode: "approval-required" });
          yield* runTurn(opened, fake, thread, { runOrdinal: 2, runtimeMode: "full-access" });

          assert.deepStrictEqual(methodsOf(fake), [
            "droid.initialize_session",
            "droid.add_user_message",
            "droid.update_session_settings",
            "droid.add_user_message",
          ]);
          assert.deepStrictEqual(requestsOf(fake, "droid.update_session_settings")[0]?.params, {
            interactionMode: "auto",
            autonomyLevel: "high",
            modelId: MODEL,
            reasoningEffort: "high",
          });
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "a mode changed mid-turn reaches the running session once, and the next turn sends nothing",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          const setRuntimeMode = opened.runtime.setRuntimeMode;
          if (setRuntimeMode === undefined) return assert.fail("Droid switches modes in session");
          yield* startTurn(opened.runtime, thread);
          yield* fake.current().settle;
          yield* setRuntimeMode({ providerThread: thread, runtimeMode: "full-access" });
          yield* setRuntimeMode({ providerThread: thread, runtimeMode: "full-access" });
          yield* fake.current().emit(completed(1));
          yield* opened.takeEvent(isTerminal);
          yield* runTurn(opened, fake, thread, { runOrdinal: 2, runtimeMode: "full-access" });

          assert.deepStrictEqual(methodsOf(fake), [
            "droid.initialize_session",
            "droid.add_user_message",
            "droid.update_session_settings",
            "droid.add_user_message",
          ]);
          assert.deepStrictEqual(requestsOf(fake, "droid.update_session_settings")[0]?.params, {
            interactionMode: "auto",
            autonomyLevel: "high",
            modelId: MODEL,
            reasoningEffort: "high",
          });
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("[VAL-AUTO-005] nothing is re-sent while mode, model, and effort are unchanged", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeDroid();
        const opened = yield* openRuntime(fake);
        const thread = yield* ensure(opened);
        yield* runTurn(opened, fake, thread);
        yield* runTurn(opened, fake, thread, { runOrdinal: 2 });
        yield* runTurn(opened, fake, thread, { runOrdinal: 3 });
        assert.deepStrictEqual(methodsOf(fake), [
          "droid.initialize_session",
          "droid.add_user_message",
          "droid.add_user_message",
          "droid.add_user_message",
        ]);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("[VAL-AUTO-005] a changed model or effort sends one settings frame", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeDroid();
        const opened = yield* openRuntime(fake);
        const thread = yield* ensure(opened);
        yield* runTurn(opened, fake, thread);
        yield* runTurn(opened, fake, thread, { runOrdinal: 2, effort: "low" });
        yield* runTurn(opened, fake, thread, {
          runOrdinal: 3,
          effort: "low",
          model: "gpt-5-codex",
        });
        const updates = requestsOf(fake, "droid.update_session_settings").map(
          (request) => request.params,
        );
        assert.deepStrictEqual(updates, [
          {
            interactionMode: "auto",
            autonomyLevel: "off",
            modelId: MODEL,
            reasoningEffort: "low",
          },
          {
            interactionMode: "auto",
            autonomyLevel: "off",
            modelId: "gpt-5-codex",
            reasoningEffort: "low",
          },
        ]);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-AUTO-005] entering plan mode sends spec settings and leaving it sends auto",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          yield* runTurn(opened, fake, thread);
          yield* runTurn(opened, fake, thread, { runOrdinal: 2, interactionMode: "plan" });
          yield* runTurn(opened, fake, thread, { runOrdinal: 3 });
          const updates = requestsOf(fake, "droid.update_session_settings").map(
            (request) => request.params,
          );
          assert.deepStrictEqual(
            updates.map((params) => params["interactionMode"]),
            ["spec", "auto"],
          );
          assert.strictEqual(updates[0]?.["specModeModelId"], MODEL);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("[VAL-AUTO-006] autonomy Droid raised on its own is reset to the policy level", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeDroid();
        const opened = yield* openRuntime(fake);
        const thread = yield* ensure(opened);
        yield* runTurn(opened, fake, thread);
        yield* fake.current().emit(
          {
            type: "settings_updated",
            settings: {
              ...FAKE_DROID_DEFAULT_SETTINGS,
              reasoningEffort: "high",
              autonomyLevel: "low",
            },
          },
          null,
        );
        yield* fake.current().settle;
        yield* runTurn(opened, fake, thread, { runOrdinal: 2 });
        assert.deepStrictEqual(
          requestsOf(fake, "droid.update_session_settings").map((request) => request.params),
          [
            {
              interactionMode: "auto",
              autonomyLevel: "off",
              modelId: MODEL,
              reasoningEffort: "high",
            },
          ],
        );
        assert.deepStrictEqual(methodsOf(fake).slice(-2), [
          "droid.update_session_settings",
          "droid.add_user_message",
        ]);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-AUTO-006] a settings_updated that reports the policy level re-sends nothing",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          yield* runTurn(opened, fake, thread);
          yield* fake.current().emit(
            {
              type: "settings_updated",
              settings: { ...FAKE_DROID_DEFAULT_SETTINGS, reasoningEffort: "high" },
            },
            null,
          );
          yield* fake.current().settle;
          yield* runTurn(opened, fake, thread, { runOrdinal: 2 });
          assert.deepStrictEqual(requestsOf(fake, "droid.update_session_settings"), []);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-AUTO-006] the last settings echo wins when Droid's echoes arrive out of order",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid({
            settingsEchoes: (next, previous) => [previous, next, next],
          });
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          yield* runTurn(opened, fake, thread, { runtimeMode: "approval-required" });
          yield* runTurn(opened, fake, thread, { runOrdinal: 2, runtimeMode: "auto-accept-edits" });
          yield* runTurn(opened, fake, thread, { runOrdinal: 3, runtimeMode: "auto-accept-edits" });
          assert.deepStrictEqual(
            requestsOf(fake, "droid.update_session_settings").map(
              (request) => request.params["autonomyLevel"],
            ),
            ["low"],
          );
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-AUTO-003] a resumed session's stored autonomy is replaced before the next turn",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid({
            sessions: {
              "stored-session": {
                settings: { ...FAKE_DROID_DEFAULT_SETTINGS, autonomyLevel: "off" },
                messages: [],
              },
            },
          });
          const opened = yield* openRuntime(fake);
          const resumed = yield* opened.runtime.resumeThread({
            providerThread: yield* makeProviderThread("stored-session"),
          });
          yield* fake.current().settle;
          // The stored level already equals the policy level, yet Droid's load takes no settings,
          // so the frame is still sent.
          yield* runTurn(opened, fake, resumed, { runtimeMode: "approval-required" });
          yield* runTurn(opened, fake, resumed, {
            runOrdinal: 2,
            runtimeMode: "approval-required",
          });
          assert.deepStrictEqual(methodsOf(fake), [
            "droid.load_session",
            "droid.update_session_settings",
            "droid.add_user_message",
            "droid.add_user_message",
          ]);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
  });

  describe("terminals", () => {
    const cases = [
      { reason: "completed", status: "completed", disposition: "reusable", failed: false },
      { reason: "spec_handoff", status: "completed", disposition: "reusable", failed: false },
      { reason: "cancelled", status: "interrupted", disposition: "reusable", failed: false },
      {
        reason: "permission_rejected",
        status: "interrupted",
        disposition: "reusable",
        failed: false,
      },
      {
        reason: "model_authentication_failed",
        status: "failed",
        disposition: "reusable",
        failed: true,
      },
      { reason: "model_rate_limited", status: "failed", disposition: "reusable", failed: true },
      { reason: "model_usage_exhausted", status: "failed", disposition: "reusable", failed: true },
      { reason: "process_exit", status: "failed", disposition: "broken", failed: true },
    ] as const;

    it.effect.each(cases)(
      "[VAL-TURN-013] reason $reason ends the turn $status with one terminal",
      ({ reason, status, disposition, failed }) =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          yield* startTurn(opened.runtime, thread);
          const process = fake.current();
          yield* process.emit({
            type: "tool_call",
            toolUse: { type: "tool_use", id: "tool-1", name: "Execute", input: { command: "ls" } },
          });
          yield* process.emit(completed(1, reason));
          const terminal = yield* opened.takeEvent(isTerminal);
          yield* process.settle;

          assert.strictEqual(terminals(opened.all).length, 1);
          assert.isTrue(terminal.type === "turn.terminal");
          if (terminal.type !== "turn.terminal") return;
          assert.strictEqual(terminal.status, status);
          assert.strictEqual(terminal.threadDisposition, disposition);
          assert.strictEqual(terminal.providerTurnId, terminals(opened.all)[0]?.providerTurnId);
          if (failed) {
            assert.isTrue("failureItemOrdinal" in terminal);
            assert.isNotNull(terminal.failure);
            const failureIndex = opened.all.findIndex(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "error" &&
                "failureItemOrdinal" in terminal &&
                event.turnItem.ordinal === terminal.failureItemOrdinal,
            );
            assert.isAbove(failureIndex, -1, "an error item carries the failure ordinal");
            assert.isBelow(failureIndex, opened.all.indexOf(terminal));
          } else {
            assert.isNull(terminal.failure);
          }
          const tool = opened.all.findLast(
            (event) => event.type === "turn_item.updated" && event.turnItem.type !== "error",
          );
          assert.isTrue(
            tool?.type === "turn_item.updated" && tool.turnItem.status !== "running",
            "no tool item of the turn is still running after its terminal",
          );
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-TURN-013] an exhausted usage limit fails as usage_limit, reset by the notice before it",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          yield* startTurn(opened.runtime, thread);
          const process = fake.current();
          yield* process.emit({
            type: "create_message",
            message: {
              id: "notice-limit",
              role: "system",
              visibility: "user_only",
              content: [
                {
                  type: "text",
                  text: "You've reached your 5-hour standard usage limit (resets in 2h 26min) and your Extra Usage balance is empty.\nSwitch to Droid Core to continue.",
                },
              ],
            },
          });
          yield* process.emit(completed(1, "model_usage_exhausted"));
          const limited = yield* opened.takeEvent(isTerminal);
          assert.deepStrictEqual(limited.type === "turn.terminal" ? limited.failure : null, {
            class: "usage_limit",
            code: "model_usage_exhausted",
            message:
              "You've reached your 5-hour standard usage limit (resets in 2h 26min) and your Extra Usage balance is empty.",
            retryable: false,
            resetAt: "1970-01-01T02:27:00.000Z",
          });

          const unparsed = yield* runTurn(opened, fake, thread, {
            runOrdinal: 2,
            reason: "model_usage_exhausted",
          });
          assert.deepStrictEqual(unparsed.type === "turn.terminal" ? unparsed.failure : null, {
            class: "usage_limit",
            code: "model_usage_exhausted",
            message: "Droid reached its usage limit.",
            retryable: false,
          });
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    const hubRateLimitNotice = (inner: string) => ({
      type: "create_message",
      message: {
        id: "notice-rate-limit",
        role: "system",
        systemNotice: true,
        visibility: "user_only",
        content: [
          {
            type: "text",
            text: `BYOK Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":${JSON.stringify(inner)}}}\n\nIf this persists, verify your custom model configuration in settings.`,
          },
        ],
      },
    });

    it.effect(
      "[VAL-TURN-013] a model rate limit whose notice names its reset fails as usage_limit, reset by the notice",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          yield* startTurn(opened.runtime, thread);
          const process = fake.current();
          const inner =
            "This request would exceed your account's rate limit. Please try again later. (reset after 3h7m16s)";
          yield* process.emit({ type: "error", message: `BYOK Error: 429 ${inner}` });
          yield* process.emit(hubRateLimitNotice(inner));
          yield* process.emit(completed(1, "model_rate_limited"));
          const terminal = yield* opened.takeEvent(isTerminal);

          assert.isTrue(terminal.type === "turn.terminal");
          if (terminal.type !== "turn.terminal") return;
          assert.deepStrictEqual(terminal.failure, {
            class: "usage_limit",
            code: "model_rate_limited",
            message: inner,
            retryable: false,
            resetAt: "1970-01-01T03:08:16.000Z",
          });
          assert.strictEqual(terminal.threadDisposition, "reusable");
          const summary = threadErrorSummary(
            terminal.failure,
            sessionLastErrors(opened.all).at(-1) ?? null,
          );
          assert.strictEqual(summary.lastErrorClass, "usage_limit");
          assert.strictEqual(summary.usageLimitResetAt, "1970-01-01T03:08:16.000Z");
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-TURN-013] a model rate limit without a reset stays a retryable provider error",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          yield* startTurn(opened.runtime, thread);
          const process = fake.current();
          yield* process.emit({ type: "error", message: "BYOK Error: 429 Too many requests." });
          yield* process.emit(hubRateLimitNotice("Too many requests."));
          yield* process.emit(completed(1, "model_rate_limited"));
          const terminal = yield* opened.takeEvent(isTerminal);

          assert.deepStrictEqual(terminal.type === "turn.terminal" ? terminal.failure : null, {
            class: "provider_error",
            code: "model_rate_limited",
            message: "BYOK Error: 429 Too many requests.",
            retryable: true,
          });

          const bare = yield* runTurn(opened, fake, thread, {
            runOrdinal: 2,
            reason: "model_rate_limited",
          });
          assert.deepStrictEqual(bare.type === "turn.terminal" ? bare.failure : null, {
            class: "provider_error",
            code: "model_rate_limited",
            message: "Droid hit a model rate limit. Try again in a moment.",
            retryable: true,
          });
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
    it.effect("[VAL-TURN-013] a duplicate or late completion does not emit a second terminal", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeDroid();
        const opened = yield* openRuntime(fake);
        const thread = yield* ensure(opened);
        yield* startTurn(opened.runtime, thread);
        const process = fake.current();
        yield* process.emit(completed(1));
        yield* process.emit(completed(1));
        yield* opened.takeEvent(isTerminal);
        yield* process.emit(completed(1));
        yield* process.settle;
        assert.strictEqual(terminals(opened.all).length, 1);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-TURN-013] interrupting sends interrupt_session and the cancelled completion ends interrupted",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          yield* startTurn(opened.runtime, thread);
          const turn = yield* opened.takeEvent((event) => event.type === "provider_turn.updated");
          assert.isTrue(turn.type === "provider_turn.updated");
          if (turn.type !== "provider_turn.updated") return;
          yield* opened.runtime.interruptTurn({
            providerThread: thread,
            providerTurnId: turn.providerTurn.id,
          });
          assert.deepStrictEqual(
            requestsOf(fake, "droid.interrupt_session").map((r) => r.params),
            [{}],
          );
          yield* fake.current().emit(completed(1, "cancelled"));
          const terminal = yield* opened.takeEvent(isTerminal);
          assert.isTrue(
            terminal.type === "turn.terminal" &&
              terminal.status === "interrupted" &&
              terminal.failure === null,
          );
          const final = opened.all.findLast((event) => event.type === "provider_turn.updated");
          assert.isTrue(
            final?.type === "provider_turn.updated" && final.providerTurn.status === "interrupted",
          );
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    describe("a tool Stop cancelled", () => {
      /** Starts a turn with a running command, asks to stop it, then plays Droid's cancel answer. */
      const stopRunningCommand = (fake: FakeDroid) =>
        Effect.gen(function* () {
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          yield* startTurn(opened.runtime, thread);
          const turn = yield* opened.takeEvent((event) => event.type === "provider_turn.updated");
          if (turn.type !== "provider_turn.updated") return assert.fail("no provider turn");
          const process = fake.current();
          yield* process.emit({
            type: "tool_call",
            toolUse: {
              type: "tool_use",
              id: "tool-1",
              name: "Execute",
              input: { command: "sleep 60" },
            },
          });
          const exit = yield* opened.runtime
            .interruptTurn({ providerThread: thread, providerTurnId: turn.providerTurn.id })
            .pipe(Effect.exit);
          // Droid sends the error result twice before the cancelled completion.
          for (const messageId of ["tool-result-1", "tool-result-2"]) {
            yield* process.emit({
              type: "tool_result",
              toolUseId: "tool-1",
              messageId,
              content: "Tool execution cancelled by user",
              isError: true,
            });
          }
          yield* process.emit(completed(1, "cancelled"));
          yield* opened.takeEvent(isTerminal);
          yield* process.settle;
          const commandStatuses = opened.all.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "command_execution"
              ? [event.turnItem.status]
              : [],
          );
          return { exit, commandStatuses, terminalCount: terminals(opened.all).length };
        });

      it.effect(
        "[VAL-TURN-020] the error result Droid sends after interrupt_session settles the command interrupted",
        () =>
          Effect.gen(function* () {
            const stopped = yield* stopRunningCommand(yield* makeFakeDroid());
            assert.isTrue(Exit.isSuccess(stopped.exit));
            assert.deepStrictEqual(stopped.commandStatuses, ["running", "interrupted"]);
            assert.strictEqual(stopped.terminalCount, 1);
          }).pipe(Effect.scoped, Effect.provide(layerTest)),
      );

      it.effect(
        "[VAL-TURN-020] a failed interrupt_session leaves the later tool error failed, not interrupted",
        () =>
          Effect.gen(function* () {
            const stopped = yield* stopRunningCommand(
              yield* makeFakeDroid({
                overrides: {
                  "droid.interrupt_session": () => ({ error: { code: -32603, message: "no" } }),
                },
              }),
            );
            assert.isTrue(Exit.isFailure(stopped.exit));
            assert.deepStrictEqual(stopped.commandStatuses, ["running", "failed"]);
          }).pipe(Effect.scoped, Effect.provide(layerTest)),
      );
    });

    it.effect(
      "[VAL-TURN-013] interrupting a turn that is not active fails with the typed error",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          const exit = yield* opened.runtime
            .interruptTurn({
              providerThread: thread,
              providerTurnId: "provider-turn:other" as never,
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(exit));
          assert.include(JSON.stringify(exit), "ProviderAdapterInterruptError");
          assert.deepStrictEqual(requestsOf(fake, "droid.interrupt_session"), []);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-TURN-015] an unknown notification mid-turn is logged and dropped, and the turn completes",
      () => {
        // Installed around the whole test: the notification is dropped on a fiber started at open.
        const logs = captureLogs();
        return Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          yield* startTurn(opened.runtime, thread);
          // The last event startTurn publishes.
          yield* opened.takeEvent(
            (event) =>
              event.type === "provider_session.updated" &&
              event.providerSession.status === "running",
          );
          const before = opened.all.length;
          const process = fake.current();
          yield* process.emit({
            type: "brand_new_notification",
            payload: "SYNTHETIC-UNKNOWN-PAYLOAD",
          });
          yield* process.settle;
          yield* process.emit(completed(1));
          const terminal = yield* opened.takeEvent(isTerminal);
          assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
          yield* opened.takeEvent((event) => event.type === "provider_session.updated");
          assert.deepStrictEqual(
            opened.all.slice(before).map((event) => event.type),
            [
              "provider_thread.updated",
              "provider_turn.updated",
              "provider_thread.updated",
              "turn.terminal",
              "provider_session.updated",
            ],
            "only the completion's own events follow the dropped notification",
          );
          assert.isTrue(
            logs.entries.some((entry) => entry.text.includes("brand_new_notification")),
            "the dropped type is logged",
          );
        }).pipe(logs.provide, Effect.scoped, Effect.provide(layerTest));
      },
    );

    it.effect(
      "[VAL-REQ-014] inbound requests with no turn to show them in are cancelled at once so Droid never waits on a hidden prompt",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          yield* ensure(opened);
          const process = fake.current();
          yield* process.emitInbound("perm-1", "droid.request_permission", {
            toolUses: [],
            options: [],
          });
          yield* process.emitInbound("ask-1", "droid.ask_user", {
            toolCallId: "t",
            questions: [{ index: 0, question: "Which one?", options: ["a", "b"] }],
          });
          yield* process.emitInbound("pick-1", "droid.pick_options", { options: [] });
          yield* process.settle;
          const answers = Object.fromEntries(process.answers().map((a) => [a.id, a.result]));
          assert.deepStrictEqual(answers["perm-1"], { selectedOption: "cancel" });
          assert.deepStrictEqual(answers["ask-1"], { cancelled: true, answers: [] });
          assert.deepStrictEqual(answers["pick-1"], { selectedIds: [], cancelled: true });
          assert.deepStrictEqual(terminals(opened.all), []);
          assert.isFalse(opened.all.some((event) => event.type === "runtime_request.updated"));
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
  });

  describe("process exit", () => {
    it.effect(
      "[VAL-TURN-014] the process exiting mid-turn fails the turn broken and settles open items",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          yield* startTurn(opened.runtime, thread);
          const process = fake.current();
          yield* process.emit({
            type: "tool_call",
            toolUse: { type: "tool_use", id: "tool-1", name: "Execute", input: { command: "ls" } },
          });
          yield* process.emit({
            type: "assistant_text_delta",
            messageId: "assistant-1",
            blockIndex: 0,
            textDelta: "Working",
          });
          yield* process.settle;
          yield* process.exit(1);

          const terminal = yield* opened.takeEvent(isTerminal);
          assert.isTrue(terminal.type === "turn.terminal");
          if (terminal.type !== "turn.terminal") return;
          assert.strictEqual(terminal.status, "failed");
          assert.strictEqual(terminal.threadDisposition, "broken");
          assert.isTrue("failureItemOrdinal" in terminal);
          assert.strictEqual(terminal.failure?.class, "transport_error");

          const session = yield* opened.takeEvent(
            (event) =>
              event.type === "provider_session.updated" &&
              (event.providerSession.status === "stopped" ||
                event.providerSession.status === "error"),
          );
          assert.isTrue(session.type === "provider_session.updated");
          assert.strictEqual(terminals(opened.all).length, 1);
          const lastTool = opened.all.findLast(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
          );
          const lastText = opened.all.findLast(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
          );
          assert.isTrue(
            lastTool?.type === "turn_item.updated" && lastTool.turnItem.status === "failed",
          );
          assert.isTrue(
            lastText?.type === "turn_item.updated" && lastText.turnItem.status === "completed",
          );
          const runtimeRequests = opened.all.filter(
            (event) => event.type === "runtime_request.updated",
          );
          assert.isTrue(
            runtimeRequests.every(
              (event) =>
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status !== "pending",
            ),
          );
          const ended = yield* Deferred.await(opened.streamEnded);
          assert.isTrue(Exit.isFailure(ended));
          assert.include(JSON.stringify(ended), "ProviderAdapterEventStreamError");
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-TURN-014] a process_exit completion fails the turn broken and reports the session before the EOF follows",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          const thread = yield* ensure(opened);
          yield* startTurn(opened.runtime, thread);
          const process = fake.current();
          yield* process.emit({
            type: "tool_call",
            toolUse: { type: "tool_use", id: "tool-1", name: "Execute", input: { command: "ls" } },
          });
          yield* process.emit({
            type: "assistant_text_delta",
            messageId: "assistant-1",
            blockIndex: 0,
            textDelta: "Working",
          });
          yield* process.emit(completed(1, "process_exit"));

          const terminal = yield* opened.takeEvent(isTerminal);
          assert.isTrue(terminal.type === "turn.terminal");
          if (terminal.type !== "turn.terminal") return;
          assert.strictEqual(terminal.status, "failed");
          assert.strictEqual(terminal.threadDisposition, "broken");
          assert.strictEqual(terminal.failure?.class, "transport_error");
          assert.strictEqual(terminal.failure?.code, "process_exit");
          yield* opened.takeEvent((event) => event.type === "provider_session.updated");

          // Nothing has ended the process yet: the notification alone settled everything.
          assert.isFalse(yield* Deferred.isDone(opened.streamEnded));
          assert.deepStrictEqual(openItems(opened.all), []);
          const tool = opened.all.findLast(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
          );
          assert.isTrue(tool?.type === "turn_item.updated" && tool.turnItem.status === "failed");
          const threadUpdate = opened.all.findLast(
            (event) => event.type === "provider_thread.updated",
          );
          assert.isTrue(
            threadUpdate?.type === "provider_thread.updated" &&
              threadUpdate.providerThread.status === "error",
          );
          const session = opened.all.findLast((event) => event.type === "provider_session.updated");
          assert.isTrue(
            session?.type === "provider_session.updated" &&
              session.providerSession.status === "error" &&
              session.providerSession.lastError !== null,
          );
          assert.notInclude(sessionStatuses(opened.all), "ready");

          const next = yield* startTurn(opened.runtime, thread, { runOrdinal: 2 }).pipe(
            Effect.exit,
          );
          assert.isTrue(Exit.isFailure(next), "a session whose process is exiting takes no turn");

          yield* process.exit(0);
          const ended = yield* Deferred.await(opened.streamEnded);
          assert.isTrue(Exit.isFailure(ended));
          assert.strictEqual(terminals(opened.all).length, 1);
          assert.deepStrictEqual(openItems(opened.all), []);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-TURN-014] a process_exit completion while the session closes ends the turn interrupted, broken, and stopped",
      () =>
        Effect.gen(function* () {
          const interruptSeen = yield* Deferred.make<void>();
          const fake = yield* makeFakeDroid({
            overrides: {
              // Held so the close stays in flight while Droid reports the exit.
              "droid.interrupt_session": () => {
                Deferred.doneUnsafe(interruptSeen, Exit.void);
                return "silent";
              },
            },
          });
          const sessionScope = yield* Scope.make();
          const opened = yield* openRuntime(fake, { sessionScope });
          const thread = yield* ensure(opened);
          yield* startTurn(opened.runtime, thread);
          const process = fake.current();
          yield* process.emit({
            type: "tool_call",
            toolUse: { type: "tool_use", id: "tool-1", name: "Execute", input: { command: "ls" } },
          });
          yield* process.settle;
          yield* Scope.close(sessionScope, Exit.void).pipe(Effect.forkScoped);
          yield* Deferred.await(interruptSeen);
          yield* process.emit(completed(1, "process_exit"));

          const terminal = yield* opened.takeEvent(isTerminal);
          assert.isTrue(
            terminal.type === "turn.terminal" &&
              terminal.status === "interrupted" &&
              terminal.threadDisposition === "broken" &&
              terminal.failure === null,
          );
          yield* opened.takeEvent((event) => event.type === "provider_session.updated");
          assert.strictEqual(sessionStatuses(opened.all).at(-1), "stopped");

          yield* TestClock.adjust("10 seconds");
          const ended = yield* Deferred.await(opened.streamEnded);
          assert.isTrue(Exit.isSuccess(ended));
          assert.strictEqual(terminals(opened.all).length, 1);
          assert.deepStrictEqual(openItems(opened.all), []);
          const tool = opened.all.findLast(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
          );
          assert.isTrue(
            tool?.type === "turn_item.updated" && tool.turnItem.status === "interrupted",
          );
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-TURN-014] the process exiting while idle ends the session without a terminal",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake);
          yield* ensure(opened);
          yield* fake.current().exit(0);
          yield* opened.takeEvent(
            (event) =>
              event.type === "provider_session.updated" &&
              (event.providerSession.status === "stopped" ||
                event.providerSession.status === "error"),
          );
          assert.deepStrictEqual(terminals(opened.all), []);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("[VAL-TURN-006] closing the runtime scope closes the Droid session", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeDroid();
        yield* Effect.gen(function* () {
          const opened = yield* openRuntime(fake);
          yield* ensure(opened);
        }).pipe(Effect.scoped);
        assert.include(methodsOf(fake), "droid.close_session");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
  });

  describe("authentication failures", () => {
    it.effect(
      "[VAL-STATUS-008] model_authentication_failed signals the failure and a later completed turn recovers",
      () =>
        Effect.gen(function* () {
          const signals: Array<string> = [];
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake, {
            authSignal: {
              authenticationFailed: Effect.sync(() => void signals.push("failed")),
              authenticated: Effect.sync(() => void signals.push("authenticated")),
            },
          });
          const thread = yield* ensure(opened);
          const process = fake.current();
          yield* startTurn(opened.runtime, thread);
          yield* process.emit({
            type: "error",
            message: "No access token available",
            errorType: "AuthenticationError",
          });
          yield* process.emit(completed(1, "model_authentication_failed"));
          const failed = yield* opened.takeEvent(isTerminal);
          assert.isTrue(
            failed.type === "turn.terminal" &&
              failed.status === "failed" &&
              failed.failure?.code === "model_authentication_failed" &&
              failed.failure.message.includes("No access token available"),
          );
          assert.deepStrictEqual(signals, ["failed"]);

          yield* runTurn(opened, fake, thread, { runOrdinal: 2 });
          assert.deepStrictEqual(signals, ["failed", "authenticated"]);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-STATUS-008] other failures and interrupted turns send no authentication signal",
      () =>
        Effect.gen(function* () {
          const signals: Array<string> = [];
          const fake = yield* makeFakeDroid();
          const opened = yield* openRuntime(fake, {
            authSignal: {
              authenticationFailed: Effect.sync(() => void signals.push("failed")),
              authenticated: Effect.sync(() => void signals.push("authenticated")),
            },
          });
          const thread = yield* ensure(opened);
          yield* runTurn(opened, fake, thread, { reason: "model_rate_limited" });
          yield* runTurn(opened, fake, thread, { runOrdinal: 2, reason: "cancelled" });
          assert.deepStrictEqual(signals, []);
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
  });

  describe("history and snapshots", () => {
    const userMessage = (id: string, text: string, extra: Record<string, unknown> = {}) => ({
      id,
      role: "user",
      content: [{ type: "text", text }],
      createdAt: 1_700_000_000_000,
      ...extra,
    });
    const assistantMessage = (id: string, text: string) => ({
      id,
      role: "assistant",
      content: [{ type: "text", text }],
      createdAt: 1_700_000_001_000,
    });

    it.effect(
      "[VAL-TURN-016] readThreadSnapshot returns the visible history and the flags say so",
      () =>
        Effect.gen(function* () {
          const fake = yield* makeFakeDroid({
            sessions: {
              "stored-session": {
                settings: FAKE_DROID_DEFAULT_SETTINGS,
                messages: [
                  userMessage("u1", "What is 2+2?"),
                  assistantMessage("a1", "It is 4."),
                  {
                    id: "t1",
                    role: "tool",
                    content: [{ type: "tool_result", content: "ignored" }],
                  },
                ],
              },
            },
          });
          const opened = yield* openRuntime(fake);
          const capabilities = yield* opened.adapter.getCapabilities();
          assert.isTrue(capabilities.threads.canReadThreadSnapshot);
          assert.isTrue(capabilities.checkpointing.providerCanReadConversationSnapshot);
          const resumed = yield* opened.runtime.resumeThread({
            providerThread: yield* makeProviderThread("stored-session"),
          });
          const snapshot = yield* opened.runtime.readThreadSnapshot({ providerThread: resumed });
          assert.deepStrictEqual(
            snapshot.messages.map((message) => [message.role, message.text, message.createdBy]),
            [
              ["user", "What is 2+2?", "user"],
              ["assistant", "It is 4.", "agent"],
            ],
          );
          assert.deepStrictEqual(snapshot.runtimeRequests, []);
          assert.strictEqual(snapshot.providerThread.id, resumed.id);
          assert.isTrue(
            snapshot.messages.every(
              (message) => message.threadId === THREAD_ID && message.streaming === false,
            ),
          );
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect("[VAL-TURN-016] a snapshot for a thread this session does not host is refused", () =>
      Effect.gen(function* () {
        const fake = yield* makeFakeDroid();
        const opened = yield* openRuntime(fake);
        const exit = yield* opened.runtime
          .readThreadSnapshot({ providerThread: yield* makeProviderThread("elsewhere") })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(exit));
        assert.include(JSON.stringify(exit), "ProviderAdapterReadThreadSnapshotError");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );

    it.effect(
      "[VAL-TURN-021] injected context messages never appear in an event, an item, or a snapshot",
      () =>
        Effect.gen(function* () {
          const CONTEXT_TEXT = "SYNTHETIC-PRIVATE-CONTEXT-7f3a-never-visible";
          const REMINDER_TEXT = "SYNTHETIC-SYSTEM-REMINDER-91bc-never-visible";
          const LLM_ONLY_TEXT = "SYNTHETIC-LLM-ONLY-4d2e-never-visible";
          const fake = yield* makeFakeDroid({
            sessions: {
              "stored-session": {
                settings: FAKE_DROID_DEFAULT_SETTINGS,
                messages: [
                  userMessage("context-0b1c2d3e", CONTEXT_TEXT, { visibility: "llm_only" }),
                  userMessage("u1", "What is 2+2?"),
                  userMessage("__internal__system-reminder__8a9b", REMINDER_TEXT, {
                    visibility: "llm_only",
                  }),
                  assistantMessage("a1", "It is 4."),
                  userMessage("v1", LLM_ONLY_TEXT, { visibility: "llm_only" }),
                ],
              },
            },
          });
          const opened = yield* openRuntime(fake);
          const resumed = yield* opened.runtime.resumeThread({
            providerThread: yield* makeProviderThread("stored-session"),
          });
          yield* startTurn(opened.runtime, resumed, { text: "And 3+3?" });
          const process = fake.current();
          yield* process.emit({
            type: "create_message",
            message: {
              id: "context-live",
              role: "user",
              visibility: "llm_only",
              content: [],
            },
          });
          yield* process.emit({
            type: "assistant_text_delta",
            messageId: "a2",
            blockIndex: 0,
            textDelta: "It is 6.",
          });
          yield* process.emit({ type: "assistant_text_complete", messageId: "a2", blockIndex: 0 });
          yield* process.emit(completed(1));
          yield* opened.takeEvent(isTerminal);
          const snapshot = yield* opened.runtime.readThreadSnapshot({ providerThread: resumed });

          const everything = JSON.stringify({
            events: opened.all,
            snapshot,
            frames: fake.current().frames(),
          });
          const withoutFrames = JSON.stringify({ events: opened.all, snapshot });
          for (const secret of [CONTEXT_TEXT, REMINDER_TEXT, LLM_ONLY_TEXT]) {
            assert.notInclude(withoutFrames, secret);
          }
          assert.include(everything, "And 3+3?");
          assert.deepStrictEqual(
            snapshot.messages.map((message) => message.text),
            ["What is 2+2?", "It is 4."],
          );
        }).pipe(Effect.scoped, Effect.provide(layerTest)),
    );
  });

  describe("against the mock agent", () => {
    const openMock = Effect.fnUntraced(function* (env: Record<string, string> = {}) {
      const mock = yield* makeRpcMockAgent(env);
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const opened = yield* openRuntime(undefined, {
        spawner,
        binaryPath: mock.binaryPath,
      });
      return { mock, opened };
    });

    const mockLayer = Layer.mergeAll(
      layerTest,
      TestProviderHost.layer({ cwd: process.cwd() }).pipe(Layer.provide(NodeServices.layer)),
    );

    it.effect("[VAL-TURN-006] a plain turn completes through the real runtime", () =>
      live(
        Effect.gen(function* () {
          const { opened } = yield* openMock();
          const thread = yield* ensure(opened);
          yield* startTurn(opened.runtime, thread, { text: "Say hi" });
          const terminal = yield* opened.takeEvent(isTerminal);
          assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
          const started = opened.all.find(
            (event) =>
              event.type === "provider_turn.updated" && event.providerTurn.status === "running",
          );
          assert.isTrue(
            started?.type === "provider_turn.updated" &&
              started.providerTurn.nativeTurnRef?.nativeId === messageIdFor(1),
          );
        }).pipe(Effect.scoped, Effect.provide(mockLayer)),
      ),
    );

    it.effect("[VAL-TURN-015] UNKNOWN_EVENT mid-turn is dropped and the turn completes", () =>
      live(
        Effect.gen(function* () {
          const { opened } = yield* openMock();
          const thread = yield* ensure(opened);
          yield* startTurn(opened.runtime, thread, { text: "UNKNOWN_EVENT please" });
          const terminal = yield* opened.takeEvent(isTerminal);
          assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
          assert.isFalse(
            opened.all.some(
              (event) => event.type === "turn_item.updated" && event.turnItem.type === "error",
            ),
          );
        }).pipe(Effect.scoped, Effect.provide(mockLayer)),
      ),
    );

    it.effect("[VAL-TURN-014] CRASH_MID_TURN fails the turn broken and the session stops", () =>
      live(
        Effect.gen(function* () {
          const { opened } = yield* openMock();
          const thread = yield* ensure(opened);
          yield* startTurn(opened.runtime, thread, { text: "CRASH_MID_TURN please" });
          const terminal = yield* opened.takeEvent(isTerminal);
          assert.isTrue(
            terminal.type === "turn.terminal" &&
              terminal.status === "failed" &&
              terminal.threadDisposition === "broken",
          );
          const ended = yield* Deferred.await(opened.streamEnded);
          assert.isTrue(Exit.isFailure(ended));
          assert.strictEqual(terminals(opened.all).length, 1);
        }).pipe(Effect.scoped, Effect.provide(mockLayer)),
      ),
    );

    it.effect(
      "[VAL-TURN-014] EXIT_MID_TURN completes with process_exit and fails the turn broken",
      () =>
        live(
          Effect.gen(function* () {
            const { opened } = yield* openMock();
            const thread = yield* ensure(opened);
            yield* startTurn(opened.runtime, thread, { text: "EXIT_MID_TURN please" });
            const terminal = yield* opened.takeEvent(isTerminal);
            assert.isTrue(
              terminal.type === "turn.terminal" &&
                terminal.status === "failed" &&
                terminal.threadDisposition === "broken" &&
                terminal.failure?.code === "process_exit",
            );
            // The mock exits right after the completion, so the EOF follows it.
            const ended = yield* Deferred.await(opened.streamEnded);
            assert.isTrue(Exit.isFailure(ended));
            assert.strictEqual(terminals(opened.all).length, 1);
            assert.deepStrictEqual(openItems(opened.all), []);
            assert.notInclude(sessionStatuses(opened.all), "ready");
            const finalStatus = sessionStatuses(opened.all).at(-1);
            assert.isTrue(finalStatus === "stopped" || finalStatus === "error");
            const items = opened.all.filter(
              (event) => event.type === "turn_item.updated" && event.turnItem.type !== "error",
            );
            assert.isAbove(items.length, 0);
            const runtimeRequests = opened.all.filter(
              (event) => event.type === "runtime_request.updated",
            );
            assert.isTrue(
              runtimeRequests.every(
                (event) =>
                  event.type === "runtime_request.updated" &&
                  event.runtimeRequest.status !== "pending",
              ),
            );
          }).pipe(Effect.scoped, Effect.provide(mockLayer)),
        ),
    );

    it.effect(
      "[VAL-STATUS-008] AUTH_FAIL fails the turn and signals the authentication failure",
      () =>
        live(
          Effect.gen(function* () {
            const signals: Array<string> = [];
            const mock = yield* makeRpcMockAgent();
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
            const opened = yield* openRuntime(undefined, {
              spawner,
              binaryPath: mock.binaryPath,
              authSignal: {
                authenticationFailed: Effect.sync(() => void signals.push("failed")),
                authenticated: Effect.sync(() => void signals.push("authenticated")),
              },
            });
            const thread = yield* ensure(opened);
            yield* startTurn(opened.runtime, thread, { text: "AUTH_FAIL please" });
            const terminal = yield* opened.takeEvent(isTerminal);
            assert.isTrue(
              terminal.type === "turn.terminal" &&
                terminal.status === "failed" &&
                terminal.failure?.code === "model_authentication_failed",
            );
            assert.deepStrictEqual(signals, ["failed"]);
            yield* startTurn(opened.runtime, thread, { runOrdinal: 2, text: "plain again" });
            yield* opened.takeEvent(isTerminal);
            assert.deepStrictEqual(signals, ["failed", "authenticated"]);
          }).pipe(Effect.scoped, Effect.provide(mockLayer)),
        ),
    );

    it.effect("[VAL-TURN-004] a second process resumes the first process's session", () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-droid-state-" });
          const mock = yield* makeRpcMockAgent({ DROID_MOCK_STATE_DIR: stateDir });
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const first = yield* Effect.gen(function* () {
            const opened = yield* openRuntime(undefined, { spawner, binaryPath: mock.binaryPath });
            return yield* ensure(opened);
          }).pipe(Effect.scoped);
          const second = yield* openRuntime(undefined, { spawner, binaryPath: mock.binaryPath });
          const resumed = yield* second.runtime.resumeThread({ providerThread: first });
          assert.strictEqual(resumed.nativeThreadRef?.nativeId, first.nativeThreadRef?.nativeId);
          yield* startTurn(second.runtime, resumed, { text: "after resume" });
          const terminal = yield* second.takeEvent(isTerminal);
          assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
          const recv = (yield* mock.readLog)
            .filter((entry) => entry["type"] === "recv")
            .map((entry) => asRecord(entry["message"])["method"]);
          assert.deepStrictEqual(
            recv.filter((method) => method === "droid.update_session_settings"),
            ["droid.update_session_settings"],
          );
        }).pipe(Effect.scoped, Effect.provide(mockLayer)),
      ),
    );
  });
});
