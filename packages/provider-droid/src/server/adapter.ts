import { AgentScope, trackAgentProcess } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderRef,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { isModelPrivate } from "@t3tools/contracts/model";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import { T3_CODE_ORCHESTRATION_INSTRUCTIONS } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import {
  makeProviderFailure,
  makeProviderFailureTurnItem,
} from "@t3tools/provider-core/server/failure";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  AGENT_FEEDBACK_INSTRUCTIONS,
  buildRuntimeInstructions,
} from "@t3tools/provider-core/server/runtimeInstructions";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import * as ThreadIdentity from "@t3tools/provider-core/server/threadIdentity";

import { DroidSettings } from "../settings.ts";
import { DroidAuthSignal } from "./authSignal.ts";
import {
  createDroidTurnState,
  DROID_ZERO_COUNTS,
  droidBackgroundCommandStarted,
  droidBackgroundProcessIds,
  droidBackgroundScript,
  droidCompactionEvents,
  droidScriptCalls,
  droidTodoSteps,
  mapDroidNotification,
  mapDroidProposedPlan,
  mapDroidTodoList,
  settleDroidTurn,
  type DroidEventContext,
  type DroidMapperState,
  type DroidNotification,
} from "./events.ts";
import { droidModelPrivateByDefault, readDroidCustomModelRoutes } from "./factorySettings.ts";
import {
  droidForkRewindMessageId,
  droidMessageIds,
  droidRollbackMessageId,
  visibleDroidHistory,
  type DroidHistoryMessage,
} from "./history.ts";
import {
  DROID_ASK_USER_CANCELLED,
  DROID_PICK_OPTIONS_CANCELLED,
  droidBackgroundCommandEnded,
  droidMessageText,
  droidTaskCompletionOf,
  droidWakeMessageId,
  type DroidTaskCompletion,
  type DroidTokenCounts,
} from "./protocol.ts";
import {
  DROID_CANCEL_OPTION,
  DROID_EXIT_SPEC_MODE,
  droidApprovalRequest,
  droidAskUserReply,
  droidExitSpecModePlan,
  droidPermissionReply,
  droidUserInputRequest,
  type DroidApprovalRequest,
  type DroidUserInputRequest,
} from "./requests.ts";
import * as DroidPrivateThreads from "./privateThreads.ts";
import {
  DroidRpcTerminatedError,
  makeDroidRpcRuntime,
  makeRedactor,
  type DroidRpcEvent,
} from "./rpc.ts";
import {
  appendIdentity,
  identityBlock,
  identityBlockIn,
  rewriteSessionIdentity,
  verifySessionIdentitySettings,
} from "./sessionIdentity.ts";
import {
  droidHoldsSettings,
  droidModelCatalog,
  droidRaisedRuntimeMode,
  droidSessionSettings,
  droidSettingsParams,
  DROID_SUBAGENT_TOOL_IDS,
  droidDisabledToolIdsWithSubagents,
  resolveDroidModelId,
  withDroidReport,
  type DroidKnownSettings,
  type DroidModelInfo,
  type DroidSessionSettings,
} from "./sessionSettings.ts";
import {
  droidTranscriptEntries,
  droidTranscriptRecords,
  findDroidSessionTranscript,
} from "./sessionTranscripts.ts";
import { definedDroidEnvironment } from "./status.ts";
import {
  droidChildThreadHistory,
  droidSubagentRoster,
  droidTaskCall,
  droidTaskCompletionOutcome,
  isSettledDroidSubagent,
  launchDroidSubagent,
  noteDroidTaskCall,
  settleDroidSubagent,
  settleDroidTaskResult,
  settleDroppedDroidTaskResult,
  type DroidSubagent,
  type DroidSubagentOutcome,
  type DroidSubagentUpdate,
} from "./subagents.ts";
import { droidLogPath, droidLongRateLimitWait, readDroidLogTail } from "./retryWaits.ts";
import { droidUsageLimitNotice, type DroidUsageLimitNotice } from "./usageLimits.ts";

export const DROID_PROVIDER = ProviderDriverKind.make("droid");

const DROID_SIGN_IN_HINT = "Set FACTORY_API_KEY or run `droid` once to sign in.";

const DroidProviderCapabilitiesV2 = {
  // Droid enforces the autonomy level itself; t3 sends it and never gates tools.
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
} satisfies OrchestrationV2ProviderCapabilities;

export interface DroidAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: DroidSettings;
  readonly environment: NodeJS.ProcessEnv;
  /** Where a continuation Droid starts on its own is offered; without it such a turn is dropped. */
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
}

/** A turn that hears nothing from Droid for this long is over: Droid is hung or has lost its way. */
const INACTIVITY_LIMIT_MILLIS = 10 * 60 * 1000;

/**
 * Silence this long makes the watchdog look in Droid's log for a 429 wait it is sitting out
 * without a word, so a rate-limited thread does not look stuck for the whole limit.
 */
const RATE_LIMIT_CHECK_AFTER_MILLIS = 2 * 60 * 1000;

/** A 429 wait with less than this left is Droid's to sit out; a longer one ends the turn. */
const LONG_RATE_LIMIT_WAIT_MILLIS = 5 * 60 * 1000;

/** How long the interrupt that precedes a watchdog kill may take. */
const WATCHDOG_INTERRUPT_TIMEOUT = "2 seconds";

/** Droid gives an MCP server 10 s to connect; past this it has given up on T3's. */
const T3_MCP_CONNECT_DEADLINE_MILLIS = 12_000;

/** A process that has not even asked to connect by now never will. */
const T3_MCP_SILENT_LIMIT_MILLIS = 60_000;

/** Droid answers `get_context_stats` from memory; a slow answer is not worth holding a resume for. */
const CONTEXT_STATS_TIMEOUT = "10 seconds";

/** Each leaves Droid on another session whenever Droid gets to it, however late. */
const SESSION_SWITCHING_METHODS: ReadonlySet<string> = new Set([
  "droid.initialize_session",
  "droid.load_session",
  "droid.fork_session",
  "droid.execute_rewind",
]);

type TurnDisposition = "reusable" | "broken";

type TurnOutcome =
  | { readonly kind: "completed" | "interrupted"; readonly disposition: TurnDisposition }
  | {
      readonly kind: "failed";
      readonly failure: OrchestrationV2ProviderFailure;
      readonly disposition: TurnDisposition;
    };

interface ActiveDroidTurn {
  readonly turnInput: ProviderAdapter.ProviderAdapterTurnInput;
  readonly providerTurn: OrchestrationV2ProviderTurn;
  mapper: DroidMapperState;
  /** The latest `error` notification's text: Droid sends the reason before the failing completion. */
  errorMessage: string | undefined;
  /**
   * Droid's usage-limit notice, sent before a `model_usage_exhausted` completion, or the relayed
   * 429 it sends before a custom model's `model_rate_limited`.
   */
  usageLimit: DroidUsageLimitNotice | undefined;
  /**
   * The native turn whose completion this turn waits for: the one its message started, or the wake
   * it took over. A compaction has none.
   */
  nativeTurnId: string | undefined;
  /** The message this turn sent, until Droid echoes it as started or a wake turns out to be ahead. */
  unstarted: { readonly messageId: string; readonly text: string } | undefined;
  /** Droid completed the native turn this t3 turn started. */
  nativeSettled: boolean;
  /** When Droid last sent anything during this turn, or t3 last answered it. */
  lastActivityMs: number;
  /** When the turn began: a retry wait Droid scheduled before it belongs to another turn. */
  readonly startedAtMs: number;
  /** The quiet window, by its `lastActivityMs`, whose rate-limit check already ran. */
  rateLimitCheckedAt: number | undefined;
  /** Why T3 asked Droid to cancel the turn: what a `cancelled` completion then ends it with. */
  cancelFailure: OrchestrationV2ProviderFailure | undefined;
  /** Completes when the turn ends, so the watchdog stops waiting on it. */
  readonly finished: Deferred.Deferred<void>;
  /** Completes when activity moves the quiet window, so the watchdog re-times its wait. */
  activity: Deferred.Deferred<void>;
  /**
   * Steers Droid accepted but has not echoed yet, by message id with the text sent. Droid queues
   * a steer behind the running native turn, so it may only start after that turn's completion:
   * the t3 turn waits for it.
   */
  readonly queuedSteers: Map<string, string>;
  /** Steers Droid runs as native turns of their own; each owes an `agent_turn_completed`. */
  readonly awaitingNative: Set<string>;
  /**
   * Set on a compaction turn until its item settles. The turn has no native turn behind it, so
   * the item settles with the turn, whichever way that ends.
   */
  compaction: { readonly ordinal: number; readonly startedAt: DateTime.Utc } | undefined;
  /**
   * The user approved a prompt for the rest of the session, so a settings report above the
   * thread's runtime mode is that approval raising Droid's autonomy, not a stale echo.
   */
  approvedForSession: boolean;
}

type PendingDroidRequestKind =
  | { readonly type: "permission"; readonly request: DroidApprovalRequest }
  | { readonly type: "user_input"; readonly request: DroidUserInputRequest };

/** An inbound Droid request t3 has shown and Droid still waits on. */
interface PendingDroidRequest {
  readonly inboundId: string;
  readonly kind: PendingDroidRequestKind;
  readonly turn: ActiveDroidTurn;
  readonly runtimeRequest: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode;
  readonly turnItem: OrchestrationV2TurnItem;
}

interface DroidThreadState {
  providerThread: OrchestrationV2ProviderThread;
  identity: string;
  /**
   * The feedback line last sent in this session. The mode can change after Droid fixes its system
   * prompt, so the line goes with a user message, and again once a compaction may have dropped it.
   */
  feedbackLine?: string | undefined;
  activeTurn: ActiveDroidTurn | null;
  history: ReadonlyArray<DroidHistoryMessage>;
  /** The thread's newest proposed plan; a later proposal supersedes it. */
  latestPlan: OrchestrationV2PlanArtifact | undefined;
  /** The thread's newest todo list; a later TodoWrite supersedes it. */
  latestTodoList: OrchestrationV2PlanArtifact | undefined;
  /**
   * The Task subagents of this session by tool use id. The roster of pending background tasks is
   * derived from the running background ones, so the two cannot disagree.
   */
  readonly subagents: Map<string, DroidSubagent>;
  /** The Scripts and `fireAndForget` Execute commands the roster lists, by tool use id. */
  readonly backgroundCommands: Map<string, OrchestrationV2PendingBackgroundTask>;
}

type DroidRequestEvent = Extract<DroidRpcEvent, { readonly _tag: "Request" }>;

/** What Droid sent while a wake waited for its turn, kept in the order it came. */
type WakeEntry =
  | { readonly kind: "notification"; readonly notification: DroidNotification }
  | { readonly kind: "request"; readonly event: DroidRequestEvent };

/**
 * A native turn Droid started by itself (a background task's report) while no t3 turn ran. Its
 * events wait here until the orchestrator starts the turn that owns them.
 */
interface DroidWake {
  readonly state: DroidThreadState;
  readonly nativeTurnId: string;
  readonly entries: Array<WakeEntry>;
  /** Droid has already completed the wake's native turn. */
  finished: boolean;
}

const backgroundSubagentsOf = (state: DroidThreadState) =>
  [...state.subagents.values()].filter(
    (subagent) => subagent.background && subagent.status === "running",
  );

const hasBackgroundWork = (state: DroidThreadState) =>
  state.backgroundCommands.size > 0 || backgroundSubagentsOf(state).length > 0;

/** How a Task subagent ends with the turn that still holds it open. */
const subagentStatusOnTurnEnd = (outcome: TurnOutcome): DroidSubagentOutcome["status"] =>
  outcome.kind === "interrupted" ? "interrupted" : "failed";

const MAX_ERROR_MESSAGE_CHARS = 1_000;

/** Droid names the session a rewind forks after this. */
const DROID_REWIND_TITLE = "T3 Code rewind";

/** Droid names the session a fork creates after this, and the rewind of a fork from an earlier turn. */
const DROID_FORK_TITLE = "T3 Code fork";

const isRpcTerminated = Schema.is(DroidRpcTerminatedError);

const field = (value: unknown, key: string): unknown =>
  Predicate.isObject(value) ? value[key] : undefined;

const describeFailure = (error: unknown): string =>
  Predicate.isError(error) ? error.message : String(error);

const droidRef = (nativeId: string): OrchestrationV2ProviderRef => ({
  driver: DROID_PROVIDER,
  nativeId,
  strength: "strong",
});

function usageLimitNoticeOf(
  notification: DroidNotification,
  now: DateTime.Utc,
): DroidUsageLimitNotice | undefined {
  const message = notification["message"];
  if (!Predicate.isObject(message)) return undefined;
  if (message["visibility"] !== "user_only" || message["role"] === "assistant") return undefined;
  return droidUsageLimitNotice(droidMessageText(message["content"]), now);
}

function terminalFailure(
  reason: string,
  errorMessage: string | undefined,
  usageLimit: DroidUsageLimitNotice | undefined,
): OrchestrationV2ProviderFailure {
  switch (reason) {
    case "model_authentication_failed":
      return makeProviderFailure({
        message: `${errorMessage ?? "Droid could not authenticate."} ${DROID_SIGN_IN_HINT}`,
        class: "provider_error",
        code: reason,
        retryable: false,
      });
    case "model_rate_limited":
      // A custom model's limit that names its reset is a usage limit: the turn can go on then.
      if (usageLimit?.resetAt !== undefined) {
        return makeProviderFailure({
          message: usageLimit.message,
          class: "usage_limit",
          code: reason,
          retryable: false,
          resetAt: usageLimit.resetAt,
        });
      }
      return makeProviderFailure({
        message: errorMessage ?? "Droid hit a model rate limit. Try again in a moment.",
        class: "provider_error",
        code: reason,
        retryable: true,
      });
    case "model_usage_exhausted":
      return makeProviderFailure({
        message: usageLimit?.message ?? errorMessage ?? "Droid reached its usage limit.",
        class: "usage_limit",
        code: reason,
        retryable: false,
        resetAt: usageLimit?.resetAt ?? null,
      });
    default:
      return makeProviderFailure({
        message: errorMessage ?? `Droid ended the turn with reason ${reason}.`,
        class: "provider_error",
        code: reason,
        retryable: false,
      });
  }
}

/**
 * Droid reports `process_exit` when it is shutting down (stdin closed, SIGTERM) and exits right
 * after, so the session is gone whether this arrives as a completion or as the EOF behind it.
 * During a close the turn was stopped on purpose.
 */
function processExitOutcome(closing: boolean, message: string): TurnOutcome {
  return closing
    ? { kind: "interrupted", disposition: "broken" }
    : {
        kind: "failed",
        failure: makeProviderFailure({
          message,
          class: "transport_error",
          code: "process_exit",
          retryable: false,
        }),
        disposition: "broken",
      };
}

function classifyCompletion(
  reason: unknown,
  errorMessage: string | undefined,
  usageLimit: DroidUsageLimitNotice | undefined,
  closing: boolean,
): TurnOutcome {
  switch (reason) {
    case undefined:
    case "completed":
    case "spec_handoff":
      return { kind: "completed", disposition: "reusable" };
    case "cancelled":
    case "permission_rejected":
      return { kind: "interrupted", disposition: "reusable" };
    case "process_exit":
      return processExitOutcome(closing, errorMessage ?? "Droid exited before the turn finished.");
    default:
      return {
        kind: "failed",
        failure: terminalFailure(String(reason), errorMessage, usageLimit),
        disposition: "reusable",
      };
  }
}

/**
 * Droid opens turns of its own for finished background work, one of them right after it loads a
 * session whose Script was cut off. A message sent meanwhile queues behind that turn, and Droid may
 * fold it in and complete only its own turn. So until the message starts, the t3 turn follows it.
 */
function followWakeAhead(turn: ActiveDroidTurn, notification: DroidNotification): void {
  if (turn.unstarted === undefined) return;
  const wakeId = droidWakeMessageId(notification);
  if (wakeId !== undefined) {
    turn.nativeTurnId = wakeId;
    turn.queuedSteers.set(turn.unstarted.messageId, turn.unstarted.text);
  } else if (field(notification["message"], "id") !== turn.unstarted.messageId) {
    return;
  }
  turn.unstarted = undefined;
}

/** Droid's echo of a queued steer tells whether it joined the running native turn or began one. */
function noteQueuedSteerStarted(turn: ActiveDroidTurn, notification: DroidNotification): void {
  const message = notification["message"];
  const messageId = field(message, "id");
  if (field(message, "role") !== "user" || !Predicate.isString(messageId)) return;
  if (!turn.queuedSteers.delete(messageId)) return;
  if (turn.nativeSettled && turn.awaitingNative.size === 0) turn.awaitingNative.add(messageId);
}

/**
 * Droid names a dropped message by its text and the JSON-RPC id of the frame that queued it, an
 * id t3 never sees, so the text picks the steer. One notification covers one message.
 */
function dropDiscardedSteer(
  turn: ActiveDroidTurn,
  notification: DroidNotification,
): ReadonlyArray<string> {
  const text = notification["text"];
  if (!Predicate.isString(text)) {
    const dropped = [...turn.queuedSteers.keys()];
    turn.queuedSteers.clear();
    return dropped;
  }
  for (const [messageId, queued] of turn.queuedSteers) {
    if (queued === text) {
      turn.queuedSteers.delete(messageId);
      return [messageId];
    }
  }
  return [];
}

/**
 * Droid ends every call to a session MCP server after 3 minutes and takes no per-server timeout
 * for one, while T3's waiting tools default to 10.
 */
const DROID_T3_TOOL_INSTRUCTIONS = `

### T3 tools in Droid

Droid names the T3 tools \`t3-code__<tool>\`, for example \`t3-code__delegate_task\`, and may list them as deferred tools to load first. Droid cancels any T3 tool call after 3 minutes, so pass \`timeoutMs\` of at most 150000 to \`request_secret\`, \`t3_thread_wait\`, and \`delegate_task\` with mode "wait", and call again when the wait times out. For long work prefer \`delegate_task\` with mode "async": the child's completion wakes this thread.`;

/**
 * Droid keeps session MCP servers out of its config files, so `initialize_session` and every
 * `load_session` pass the thread's T3 server: a process that loads a session without one keeps
 * whatever it had, and a new process has none.
 */
const droidT3McpServers = (session: McpProviderSessionConfig | undefined) =>
  session === undefined
    ? {}
    : {
        mcpServers: [
          {
            type: "http",
            name: "t3-code",
            url: session.endpoint,
            headers: [{ name: "Authorization", value: session.authorizationHeader }],
          },
        ],
      };

/** The identity stays last: a rename finds and rewrites only a trailing identity block. */
const droidSystemPrompt = (hasT3Mcp: boolean, memory: string | undefined, identity: string) =>
  ({
    type: "preset",
    preset: "droid",
    append: appendIdentity(
      buildRuntimeInstructions({ harness: "Droid" }) +
        (hasT3Mcp ? T3_CODE_ORCHESTRATION_INSTRUCTIONS + DROID_T3_TOOL_INSTRUCTIONS : "") +
        (memory === undefined ? "" : `\n\n${memory}`),
      identity,
    ),
  }) as const;

const loadedIdentity = (result: unknown) =>
  identityBlockIn(field(field(field(result, "settings"), "systemPrompt"), "append"));

const DROID_INLINE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif"]);

const cancelReply = (kind: PendingDroidRequestKind): unknown =>
  kind.type === "permission"
    ? { selectedOption: kind.request.cancelOptionId }
    : DROID_ASK_USER_CANCELLED;

export const makeDroidAdapterV2 = Effect.fn("makeDroidAdapterV2")(function* (
  options: DroidAdapterV2Options,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope;
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const authSignal = yield* DroidAuthSignal;
  const hostEnvironment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const processEnvironment = definedDroidEnvironment(options.environment);
  // Droid keeps its sessions under the home of the environment it runs in.
  const droidHome =
    processEnvironment["HOME"]?.trim() ||
    processEnvironment["USERPROFILE"]?.trim() ||
    (yield* HostProcess.HomeDirectory);
  const { continuationRequests } = options;
  const redactor = makeRedactor(
    processEnvironment["FACTORY_API_KEY"] ?? hostEnvironment["FACTORY_API_KEY"],
  );

  const protocolError = (detail: string) =>
    new ProviderAdapter.ProviderAdapterProtocolError({ driver: DROID_PROVIDER, detail });

  return ProviderAdapter.ProviderAdapter.of({
    instanceId: options.instanceId,
    driver: DROID_PROVIDER,
    getCapabilities: Effect.fn("DroidAdapter.getCapabilities")(function () {
      return Effect.succeed(DroidProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("DroidAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("DroidAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterOpenSessionInput,
    ) {
      const scope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? host.paths.cwd;
      const sessionEnvironment = {
        ...processEnvironment,
        // PortScanner.AGENT_THREAD_ENV, as a literal because this package cannot reach apps/server.
        T3CODE_THREAD_ID: input.threadId,
      };
      const stateFiles = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
        effect.pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
        );
      /** An unreadable list counts no thread; a private one still carries the mark on its provider thread. */
      const readPrivateThread = (threadId: ThreadId) =>
        stateFiles(DroidPrivateThreads.isPrivateThread(host.paths.stateDir, threadId)).pipe(
          Effect.catch((error) =>
            Effect.logWarning(
              `Droid could not read the private threads list for ${threadId}: ${describeFailure(error)}`,
            ).pipe(Effect.as(false)),
          ),
        );
      const modelIsPrivate = Effect.fnUntraced(function* (
        modelSelection: ProviderAdapter.ProviderAdapterTurnInput["modelSelection"],
      ) {
        const slug = resolveDroidModelId(modelSelection.model);
        const { privateModels } = options.settings;
        // Droid's settings file is read only for a model the user has not chosen for.
        const byDefault = Object.hasOwn(privateModels, slug)
          ? undefined
          : droidModelPrivateByDefault(
              yield* stateFiles(readDroidCustomModelRoutes(options.environment)),
              slug,
            );
        return isModelPrivate(privateModels, slug, byDefault);
      });
      /** Set once a turn of this thread ran private or it forked a private thread; never cleared. */
      let threadPrivate = yield* readPrivateThread(input.threadId);
      const launch = (privateRun: boolean) =>
        makeDroidRpcRuntime({
          binaryPath: options.settings.binaryPath || "droid",
          privateRun,
          cwd,
          env: sessionEnvironment,
          wrapLaunch: (launch) =>
            agentScope.wrap({
              ...launch,
              name: "droid",
              threadId: input.threadId,
              env: sessionEnvironment,
            }),
          onSpawn: Effect.fnUntraced(function* (pid) {
            const processScope = yield* Effect.scope;
            yield* trackAgentProcess(agentScope, processScope, pid, "droid", input.threadId);
            // Its tools carry T3CODE_THREAD_ID, so port discovery must scan while Droid runs.
            const trackAgent = host.trackAgent;
            if (trackAgent !== undefined) {
              yield* Effect.acquireRelease(Effect.sync(trackAgent), (release) =>
                Effect.sync(release),
              );
            }
          }),
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: DROID_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        );
      const openProcess = Effect.fnUntraced(function* (privateRun: boolean) {
        const processScope = yield* Scope.fork(scope);
        const rpc = yield* launch(privateRun).pipe(
          Scope.provide(processScope),
          Effect.onError(() => Scope.close(processScope, Exit.void)),
        );
        /**
         * The T3 MCP credential this process was handed, when, and when Droid last answered a load
         * or initialize: a slow answer is not yet time Droid spent not connecting.
         */
        const t3Mcp: {
          given?: {
            readonly providerSessionId: string;
            readonly at: number;
            answeredAt?: number;
            /**
             * Why a restart found this process without tools. A replacement shares the credential,
             * so its listing would otherwise count for this process too.
             */
            failed?: string;
          };
        } = {};
        return { scope: processScope, rpc, privateRun, t3Mcp };
      });
      /** One restart for T3's tools until a process lists them, so it never loops. */
      let t3McpRestart: "unused" | "tried" | "gave-up" = "unused";
      let process = yield* openProcess(
        threadPrivate || (yield* modelIsPrivate(input.modelSelection)),
      );
      let rpc = process.rpc;
      const now = yield* DateTime.now;
      let sessionEntity: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: DROID_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: resolveDroidModelId(input.modelSelection.model),
        capabilities: DroidProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterEvent,
        ProviderAdapter.ProviderAdapterError | Cause.Done
      >();
      // Event handling and the start of a turn exclude each other, so a terminal cannot overtake
      // the events that open its turn and a turn is never installed while another settles.
      const permit = yield* Semaphore.make(1);
      // Held across a process restart so setRuntimeMode waits for the new session without blocking on permit.
      const restartGate = yield* Semaphore.make(1);

      let threadState: DroidThreadState | null = null;
      /**
       * The settings Droid is known to hold: what the adapter sent, what `initialize_session` and
       * `load_session` reported, and what `settings_updated` announced since.
       */
      let known: DroidKnownSettings = {};
      /** `load_session` takes no settings, so the next turn sends them whatever `known` says. */
      let settingsOwed = false;
      /**
       * Droid moved the session onto a Droid Core model once Standard usage ran out. Asking for the
       * thread's model again only makes Droid switch back to Core and compact the conversation for
       * the model change, so turns stay on Core until Droid returns on its own or the model changes.
       */
      let coreHold: { readonly requestedModelId: string; readonly modelId: string } | undefined;
      /** What the next settings frame must set `disabledToolIds` to; set by a load that lacks them. */
      let owedDisabledToolIds: ReadonlyArray<string> | undefined;
      /** The model list the latest `initialize_session` or `load_session` reported. */
      let models: ReadonlyArray<DroidModelInfo> | undefined;
      /** Input windows and compaction limits by Droid model id; empty once Droid reported none. */
      const contextLimits = new Map<
        string,
        { readonly window?: number; readonly autoCompactThreshold?: number }
      >();
      /**
       * The policy and selection the thread last asked with. Only a turn names them and a rollback
       * names neither, so its frame is computed from these against the rewound session's models.
       */
      let asked = {
        runtimePolicy: input.runtimePolicy,
        modelSelection: input.modelSelection,
      };
      let sessionUsage: DroidTokenCounts | undefined;
      let closing = false;
      let ended = false;
      /** A stop killed the process on purpose: its exit ends the session without failing anything. */
      let stopRequested = false;
      /** Why a stop that killed the process was needed, when it was more than a user's Stop. */
      let stopReason: string | null = null;
      /** The turn Droid started on its own, held until the orchestrator starts the turn for it. */
      let pendingWake: DroidWake | null = null;
      /** Resolved once the event stream has ended and the session has published how. */
      const eventsEnded = yield* Deferred.make<void>();
      /** Keyed by the runtime request id; an entry exists exactly while Droid waits on the request. */
      const pendingRequests = new Map<string, PendingDroidRequest>();

      const logWarning = (message: string) => Effect.logWarning(redactor.text(message));
      const logDebug = (message: string) => Effect.logDebug(redactor.text(message));
      /**
       * A process that let a session request time out may still switch to that session later, so
       * turns could run where the adapter does not listen. It is stopped; the next turn gets a new one.
       */
      const abandonProcess = Effect.fnUntraced(function* (method: string) {
        stopRequested = true;
        stopReason = `Droid did not answer ${method} in time.`;
        // Nothing more is sent to a process on its way out.
        ended = true;
        yield* Effect.uninterruptible(rpc.kill);
      });
      const noteSessionOpened = (target: typeof process) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          if (target.t3Mcp.given !== undefined) target.t3Mcp.given.answeredAt = now;
        });
      const request = (method: string, params: object = {}) =>
        rpc.request(method, params).pipe(
          Effect.tap(() =>
            method === "droid.initialize_session" || method === "droid.load_session"
              ? noteSessionOpened(process)
              : Effect.void,
          ),
          Effect.tapError((error) =>
            error._tag === "DroidRpcTimeoutError" && SESSION_SWITCHING_METHODS.has(method)
              ? abandonProcess(method)
              : Effect.void,
          ),
        );
      /** `threadId` is the app thread the session will serve; its T3 tools act on that thread. */
      const t3McpServers = Effect.fnUntraced(function* (
        threadId: ThreadId | null,
        target: typeof process = process,
      ) {
        const session = yield* mcpSessions.read(threadId ?? input.threadId);
        // Droid keeps its connection across later loads, so `at` moves only with the credential.
        if (
          session !== undefined &&
          target.t3Mcp.given?.providerSessionId !== session.providerSessionId
        ) {
          const at = yield* Clock.currentTimeMillis;
          target.t3Mcp.given = { providerSessionId: session.providerSessionId, at };
        }
        return droidT3McpServers(session);
      });
      /**
       * Why this process has no T3 tools, or undefined while it may still get them. Droid reports
       * this nowhere: loading a large session blocks its event loop past its own connect timeout,
       * and it does not try again.
       */
      const failedT3McpConnection = Effect.fnUntraced(function* (threadId: ThreadId) {
        const session = yield* mcpSessions.read(threadId);
        const { given } = process.t3Mcp;
        if (
          session?.clientConnection === undefined ||
          given?.providerSessionId !== session.providerSessionId
        ) {
          return undefined;
        }
        let { failed: failure } = given;
        if (failure === undefined) {
          const { initializedAt, toolsListedAt } = yield* session.clientConnection;
          if (toolsListedAt !== undefined && toolsListedAt >= given.at) {
            t3McpRestart = "unused";
            return undefined;
          }
          const now = yield* Clock.currentTimeMillis;
          if (initializedAt !== undefined && initializedAt >= given.at) {
            if (now - initializedAt >= T3_MCP_CONNECT_DEADLINE_MILLIS) {
              failure = `asked to connect ${Math.round((now - initializedAt) / 1000)} s ago and never listed them`;
            }
          } else if (now - (given.answeredAt ?? given.at) >= T3_MCP_SILENT_LIMIT_MILLIS) {
            failure = "never asked to connect";
          }
        }
        if (failure === undefined || t3McpRestart === "unused") return failure;
        if (t3McpRestart === "tried") {
          t3McpRestart = "gave-up";
          yield* logWarning(
            `Droid still has no T3 tools after one restart attempt (it ${failure}), so its process is left running.`,
          );
        }
        return undefined;
      });
      const loadSession = (sessionId: string, threadId: ThreadId | null) =>
        t3McpServers(threadId).pipe(
          Effect.flatMap((servers) =>
            request("droid.load_session", { sessionId, loadAllMessages: true, ...servers }),
          ),
        );
      const readIdentity = (threadId: ThreadId | null) =>
        ThreadIdentity.get(host.paths.stateDir, threadId ?? input.threadId).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
          Effect.map((identity) => Option.some(identityBlock(identity))),
          Effect.catch((error) =>
            logWarning(
              `Droid could not read thread identity for ${String(threadId ?? input.threadId)}: ${describeFailure(error)}`,
            ).pipe(Effect.as(Option.none())),
          ),
        );
      const loadSessionWithIdentity = Effect.fnUntraced(function* (
        sessionId: string,
        threadId: ThreadId | null,
        identity: string,
      ) {
        const servers = yield* t3McpServers(threadId);
        const applied = yield* rewriteSessionIdentity(droidHome, sessionId, identity).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
          Effect.as(true),
          Effect.catch((error) =>
            logWarning(
              `Droid could not update session identity for ${sessionId}: ${describeFailure(error)}`,
            ).pipe(Effect.as(false)),
          ),
        );
        const result = yield* request("droid.load_session", {
          sessionId,
          loadAllMessages: true,
          ...servers,
        });
        return { result, applied };
      });
      const boundNativeId = () => threadState?.providerThread.nativeThreadRef?.nativeId;

      /** The adapter's copies of a thread record can predate the thread turning private. */
      const privateMark = (
        providerThread: OrchestrationV2ProviderThread,
      ): OrchestrationV2ProviderThread =>
        threadPrivate && providerThread.isPrivate !== true
          ? { ...providerThread, isPrivate: true }
          : providerThread;
      const emit = (event: ProviderAdapter.ProviderAdapterEvent) =>
        Queue.offer(
          events,
          event.type === "provider_thread.updated" &&
            threadPrivate &&
            event.providerThread.isPrivate !== true
            ? { ...event, providerThread: { ...event.providerThread, isPrivate: true as const } }
            : event,
        ).pipe(Effect.asVoid);

      const updateProviderSession =
        /* Provider events include streaming deltas; avoid a span for each update. */
        Effect.fnUntraced(function* (
          status: OrchestrationV2ProviderSession["status"],
          lastError: string | null = sessionEntity.lastError,
          model: string | null = sessionEntity.model,
        ) {
          const updatedAt = yield* DateTime.now;
          sessionEntity = { ...sessionEntity, status, lastError, model, updatedAt };
          yield* emit({
            type: "provider_session.updated",
            driver: DROID_PROVIDER,
            providerSession: sessionEntity,
          });
        });

      /**
       * The roster is read off the subagents and commands each time rather than kept beside them,
       * and every thread update the adapter publishes carries it, so no update can drop or
       * resurrect a task.
       */
      const rosterOf = (state: DroidThreadState) => [
        ...droidSubagentRoster(state.subagents.values()),
        ...state.backgroundCommands.values(),
      ];

      const updateProviderThread =
        /* Provider events include streaming deltas; avoid a span for each update. */
        Effect.fnUntraced(function* (
          state: DroidThreadState,
          patch: Partial<OrchestrationV2ProviderThread>,
        ) {
          const updatedAt = yield* DateTime.now;
          state.providerThread = {
            ...state.providerThread,
            ...patch,
            pendingBackgroundTasks: rosterOf(state),
            updatedAt,
          };
          yield* emit({
            type: "provider_thread.updated",
            driver: DROID_PROVIDER,
            providerThread: state.providerThread,
          });
        });

      const eventContext = (state: DroidThreadState, turn: ActiveDroidTurn): DroidEventContext => {
        const limits = known.modelId === undefined ? undefined : contextLimits.get(known.modelId);
        return {
          threadId: turn.turnInput.threadId,
          runId: turn.turnInput.runId,
          rootNodeId: turn.turnInput.rootNodeId,
          providerThread: state.providerThread,
          providerTurn: turn.providerTurn,
          derive: idAllocator.derive,
          contextWindow: limits?.window,
          autoCompactThreshold: limits?.autoCompactThreshold,
        };
      };

      /** The mapper builds `provider_thread.updated` from the thread it was given, so adopt each one. */
      const emitMapped = Effect.fnUntraced(function* (
        state: DroidThreadState,
        events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
      ) {
        for (const event of events) {
          if (event.type === "provider_thread.updated") {
            state.providerThread = privateMark(event.providerThread);
          }
          yield* emit(event);
        }
      });

      /**
       * An ended subagent's child thread, filled from the child session's transcript. Droid does
       * not stream a child's events, and by the time the subagent ends the file holds them all.
       */
      const fillChildThread = Effect.fnUntraced(function* (subagent: DroidSubagent) {
        const child = subagent.surface?.child;
        // A dropped launch ends while another subagent still runs its child.
        if (child === undefined || child === null || subagent.heldBy !== undefined) return;
        const records = yield* findDroidSessionTranscript(droidHome, child.sessionId).pipe(
          Effect.flatMap((file) =>
            file === undefined
              ? Effect.succeed([])
              : fileSystem.readFileString(file).pipe(Effect.map(droidTranscriptRecords)),
          ),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
          Effect.orElseSucceed(() => []),
        );
        const history = droidChildThreadHistory(
          subagent,
          droidTranscriptEntries(records),
          idAllocator.derive,
          yield* DateTime.now,
        );
        for (const event of history) yield* emit(event);
      });

      /**
       * Records subagent updates and publishes them. A changed roster goes out first: the run's
       * subscription stays open until the subagent's terminal arrives, and by then the thread must
       * already have stopped listing the task.
       */
      const publishSubagents = Effect.fnUntraced(function* (
        state: DroidThreadState,
        turn: ActiveDroidTurn | null,
        updates: ReadonlyArray<DroidSubagentUpdate>,
      ) {
        if (updates.length === 0) return;
        const before = rosterOf(state);
        for (const update of updates) {
          state.subagents.set(update.subagent.toolUseId, update.subagent);
          if (update.surfaced && turn !== null) {
            turn.mapper = { ...turn.mapper, nextItemOrdinal: turn.mapper.nextItemOrdinal + 1 };
          }
        }
        if (!Equal.equals(before, rosterOf(state))) yield* updateProviderThread(state, {});
        for (const update of updates) {
          // A subagent settles once, so its child thread is filled once. The history goes out
          // before the subagent ends: a background run stops listening at that point.
          if (isSettledDroidSubagent(update.subagent)) yield* fillChildThread(update.subagent);
          for (const event of update.events) yield* emit(event);
        }
      });

      const settleSubagents = Effect.fnUntraced(function* (
        state: DroidThreadState,
        subagents: ReadonlyArray<DroidSubagent>,
        outcome: DroidSubagentOutcome,
      ) {
        const now = yield* DateTime.now;
        yield* publishSubagents(
          state,
          null,
          subagents.flatMap((subagent) => settleDroidSubagent(subagent, outcome, now) ?? []),
        );
      });

      /**
       * Ends the background subagents and commands of a session the adapter stops following.
       * Droid stops them with its process, and a replaced session is never read again, so nothing
       * would clear them later.
       */
      const retireBackground = Effect.fnUntraced(function* (
        state: DroidThreadState,
        status: DroidSubagentOutcome["status"],
      ) {
        if (state.backgroundCommands.size > 0) {
          state.backgroundCommands.clear();
          yield* updateProviderThread(state, {});
        }
        yield* settleSubagents(state, backgroundSubagentsOf(state), { status, result: null });
      });

      const releaseBackgroundCommand = Effect.fnUntraced(function* (
        state: DroidThreadState,
        notification: DroidNotification,
      ) {
        const ended = droidBackgroundCommandEnded(notification);
        if (ended === undefined || !state.backgroundCommands.delete(ended)) return;
        yield* updateProviderThread(state, {});
      });

      /** A background task's report: the subagent ends with it, and the roster stops listing it. */
      const settleBackgroundTask = Effect.fnUntraced(function* (
        state: DroidThreadState,
        completion: DroidTaskCompletion,
      ) {
        const subagent = backgroundSubagentsOf(state).find(
          (candidate) => candidate.childSessionId === completion.taskId,
        );
        if (subagent === undefined) return;
        yield* settleSubagents(state, [subagent], droidTaskCompletionOutcome(completion));
      });

      const openRequest = Effect.fnUntraced(function* (
        state: DroidThreadState,
        turn: ActiveDroidTurn,
        inboundId: string,
        kind: PendingDroidRequestKind,
      ) {
        const createdAt = yield* DateTime.now;
        const requestId = yield* idAllocator.allocate.runtimeRequest({
          driver: DROID_PROVIDER,
          providerTurnId: turn.providerTurn.id,
          nativeRequestId: inboundId,
        });
        const nodeId = idAllocator.derive.approvalNode({ requestId });
        const nativeRef = droidRef(inboundId);
        const ordinal = turn.mapper.nextItemOrdinal;
        turn.mapper = { ...turn.mapper, nextItemOrdinal: ordinal + 1 };
        const runtimeRequest: OrchestrationV2RuntimeRequest = {
          id: requestId,
          nodeId,
          providerTurnId: turn.providerTurn.id,
          nativeRequestRef: nativeRef,
          kind: kind.type === "permission" ? kind.request.requestKind : "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: input.providerSessionId },
          createdAt,
          resolvedAt: null,
        };
        const node: OrchestrationV2ExecutionNode = {
          id: nodeId,
          threadId: turn.turnInput.threadId,
          runId: turn.turnInput.runId,
          parentNodeId: turn.turnInput.rootNodeId,
          rootNodeId: turn.turnInput.rootNodeId,
          kind: kind.type === "permission" ? "approval_request" : "user_input_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId: state.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: nativeRef,
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: createdAt,
          completedAt: null,
        };
        const itemBase = {
          id: idAllocator.derive.approvalTurnItem({ requestId }),
          threadId: turn.turnInput.threadId,
          runId: turn.turnInput.runId,
          nodeId,
          providerThreadId: state.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: nativeRef,
          parentItemId: null,
          ordinal,
          status: "waiting",
          startedAt: createdAt,
          completedAt: null,
          updatedAt: createdAt,
        } as const;
        const turnItem: OrchestrationV2TurnItem =
          kind.type === "permission"
            ? {
                ...itemBase,
                title: kind.request.title,
                type: "approval_request",
                requestId,
                requestKind: kind.request.requestKind,
                ...(kind.request.prompt === undefined ? {} : { prompt: kind.request.prompt }),
                ...(kind.request.reason === undefined ? {} : { reason: kind.request.reason }),
                ...(kind.request.appName === undefined ? {} : { appName: kind.request.appName }),
                options: kind.request.options,
              }
            : {
                ...itemBase,
                title: kind.request.questions[0]?.header ?? "Droid question",
                type: "user_input_request",
                requestId,
                questions: kind.request.questions,
              };
        pendingRequests.set(String(requestId), {
          inboundId,
          kind,
          turn,
          runtimeRequest,
          node,
          turnItem,
        });
        yield* emit({
          type: "runtime_request.updated",
          driver: DROID_PROVIDER,
          threadId: node.threadId,
          runtimeRequest,
        });
        yield* emit({ type: "node.updated", driver: DROID_PROVIDER, node });
        yield* emit({ type: "turn_item.updated", driver: DROID_PROVIDER, turnItem });
      });

      /** The caller has already removed `pending` from the registry. */
      const settleRequest = Effect.fnUntraced(function* (
        pending: PendingDroidRequest,
        status: "resolved" | "cancelled",
        outcome: Pick<OrchestrationV2RuntimeRequest, "decision" | "answers">,
      ) {
        const resolvedAt = yield* DateTime.now;
        yield* emit({
          type: "runtime_request.updated",
          driver: DROID_PROVIDER,
          threadId: pending.node.threadId,
          runtimeRequest: { ...pending.runtimeRequest, ...outcome, status, resolvedAt },
        });
        yield* emit({
          type: "node.updated",
          driver: DROID_PROVIDER,
          node: {
            ...pending.node,
            status: status === "resolved" ? "completed" : "cancelled",
            completedAt: resolvedAt,
          },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: DROID_PROVIDER,
          turnItem: {
            ...pending.turnItem,
            status: status === "resolved" ? "completed" : "cancelled",
            completedAt: resolvedAt,
            updatedAt: resolvedAt,
          },
        });
      });

      /**
       * Droid waits on every inbound request it sent, so a request t3 stops showing is answered
       * with its cancel shape first. `reply` is false once the process is gone.
       */
      const cancelOpenRequests = Effect.fnUntraced(function* (reply: boolean) {
        const open = [...pendingRequests.values()];
        pendingRequests.clear();
        for (const pending of open) {
          if (reply) {
            yield* rpc.respond(pending.inboundId, cancelReply(pending.kind)).pipe(Effect.ignore);
          }
          yield* settleRequest(pending, "cancelled", { decision: "cancel" });
        }
      });

      /** Adopts the orchestrator's row when there is one so its identity survives the new session. */
      const bindThread = (
        sessionId: string,
        row: OrchestrationV2ProviderThread | undefined,
        appThreadId: OrchestrationV2ProviderThread["appThreadId"],
        at: DateTime.Utc,
      ): OrchestrationV2ProviderThread =>
        row !== undefined
          ? {
              ...row,
              providerSessionId: input.providerSessionId,
              nativeThreadRef: droidRef(sessionId),
              status: "idle",
              // A new session starts no background task, whatever the row listed for the old one.
              pendingBackgroundTasks: [],
              updatedAt: at,
            }
          : {
              id: idAllocator.derive.providerThread({
                driver: DROID_PROVIDER,
                nativeThreadId: sessionId,
              }),
              driver: DROID_PROVIDER,
              providerInstanceId: options.instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId,
              ownerNodeId: null,
              nativeThreadRef: droidRef(sessionId),
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              pendingBackgroundTasks: [],
              contextUsage: null,
              nativeMetadata: null,
              goal: null,
              createdAt: at,
              updatedAt: at,
            };

      const reportDiscardedSteers = (turn: ActiveDroidTurn, messageIds: ReadonlyArray<string>) =>
        Effect.forEach(
          messageIds,
          (messageId) =>
            emit({
              type: "steer.discarded",
              driver: DROID_PROVIDER,
              threadId: turn.turnInput.threadId,
              messageId: MessageId.make(messageId),
            }),
          { discard: true },
        );

      /**
       * Settles the turn and emits its one terminal. Detaching the turn first is what makes a
       * duplicate or late completion harmless.
       */
      const finishTurn = Effect.fnUntraced(function* (
        state: DroidThreadState,
        turn: ActiveDroidTurn,
        outcome: TurnOutcome,
      ) {
        if (state.activeTurn !== turn) return;
        state.activeTurn = null;
        yield* Deferred.succeed(turn.finished, undefined);
        // Before the terminal: no request may outlive the turn it belongs to.
        yield* cancelOpenRequests(!ended);
        if (turn.compaction !== undefined) {
          const { ordinal, startedAt } = turn.compaction;
          turn.compaction = undefined;
          yield* emitMapped(
            state,
            droidCompactionEvents(
              eventContext(state, turn),
              {
                ordinal,
                startedAt,
                status:
                  outcome.kind === "completed"
                    ? "completed"
                    : outcome.kind === "failed"
                      ? "failed"
                      : "cancelled",
              },
              yield* DateTime.now,
            ),
          );
        }
        // An awaited subagent ends with the turn that waits on it. A background one outlives the
        // turn, unless the process goes away with it.
        const processGone = outcome.disposition === "broken" || ended;
        if (processGone) state.backgroundCommands.clear();
        // Droid drops queued steers on an interrupt, and a dead process takes them along. Its
        // discard notice can trail Stop's reply, and an idle session has nothing to match it to.
        const cancelled =
          outcome.kind === "interrupted" ||
          (outcome.kind === "failed" && outcome.failure === turn.cancelFailure);
        if (cancelled || processGone) {
          yield* reportDiscardedSteers(turn, [...turn.queuedSteers.keys()]);
          turn.queuedSteers.clear();
        }
        yield* settleSubagents(
          state,
          [...state.subagents.values()].filter(
            (subagent) =>
              subagent.status === "running" &&
              (subagent.background
                ? processGone
                : subagent.providerTurnId === turn.providerTurn.id),
          ),
          { status: subagentStatusOnTurnEnd(outcome), result: null },
        );
        for (const [toolUseId, subagent] of state.subagents) {
          if (subagent.providerTurnId === turn.providerTurn.id && subagent.surface === undefined) {
            state.subagents.delete(toolUseId);
          }
        }
        const completedAt = yield* DateTime.now;
        const settled = settleDroidTurn(
          turn.mapper,
          eventContext(state, turn),
          outcome.kind,
          completedAt,
        );
        turn.mapper = settled.state;
        yield* emitMapped(state, settled.events);
        sessionUsage = turn.mapper.sessionUsage;

        yield* emit({
          type: "provider_turn.updated",
          driver: DROID_PROVIDER,
          threadId: turn.turnInput.threadId,
          providerTurn: {
            ...turn.providerTurn,
            status: outcome.kind,
            completedAt,
            ...(turn.mapper.turnTokenUsage === undefined
              ? {}
              : { turnTokenUsage: turn.mapper.turnTokenUsage }),
          },
        });
        yield* updateProviderThread(state, {
          status: outcome.disposition === "broken" ? "error" : "idle",
        });

        const base = {
          type: "turn.terminal",
          driver: DROID_PROVIDER,
          providerThreadId: state.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          runOrdinal: turn.turnInput.runOrdinal,
          threadDisposition: outcome.disposition,
        } as const;
        if (outcome.kind === "failed") {
          const failureItemOrdinal = settled.state.nextItemOrdinal;
          yield* emit({
            type: "turn_item.updated",
            driver: DROID_PROVIDER,
            turnItem: makeProviderFailureTurnItem({
              driver: DROID_PROVIDER,
              threadId: turn.turnInput.threadId,
              runId: turn.turnInput.runId,
              nodeId: turn.turnInput.rootNodeId,
              providerThreadId: state.providerThread.id,
              providerTurnId: turn.providerTurn.id,
              itemOrdinal: failureItemOrdinal,
              failure: outcome.failure,
              occurredAt: completedAt,
            }),
          });
          yield* emit({
            ...base,
            status: "failed",
            failure: outcome.failure,
            failureItemOrdinal,
          });
        } else {
          yield* emit({ ...base, status: outcome.kind, failure: null });
        }
      });

      /** Ends the turn and moves the session to the status the outcome leaves it in. */
      const settleTurn = Effect.fnUntraced(function* (
        state: DroidThreadState,
        turn: ActiveDroidTurn,
        outcome: TurnOutcome,
      ) {
        yield* finishTurn(state, turn, outcome);
        const lastError = outcome.kind === "failed" ? outcome.failure.message : null;
        if (outcome.disposition === "broken") {
          // Droid exits right after this, but the EOF is a separate event: the session must not
          // look ready or take a turn in between.
          ended = true;
          yield* updateProviderSession(closing ? "stopped" : "error", lastError);
        } else {
          yield* updateProviderSession("ready", lastError);
        }
      });

      const settleNativeOutcome = Effect.fnUntraced(function* (
        state: DroidThreadState,
        turn: ActiveDroidTurn,
        outcome: TurnOutcome,
      ) {
        // Signalled before the terminal goes out, so whoever sees the terminal sees the status flip.
        if (outcome.kind === "failed") {
          if (outcome.failure.code === "model_authentication_failed") {
            yield* authSignal.authenticationFailed;
          }
        } else if (outcome.kind === "completed") {
          yield* authSignal.authenticated;
        }
        yield* settleTurn(state, turn, outcome);
      });

      const handleCompletion = Effect.fnUntraced(function* (
        state: DroidThreadState,
        turn: ActiveDroidTurn,
        notification: DroidNotification,
      ) {
        const completedAt = yield* DateTime.now;
        const mapped = mapDroidNotification(
          turn.mapper,
          eventContext(state, turn),
          notification,
          completedAt,
        );
        turn.mapper = mapped.state;
        yield* emitMapped(state, mapped.events);

        const classified = classifyCompletion(
          notification["reason"],
          turn.errorMessage,
          turn.usageLimit,
          closing,
        );
        const outcome: TurnOutcome =
          classified.kind === "interrupted" &&
          turn.cancelFailure !== undefined &&
          !turn.mapper.interruptRequested
            ? { kind: "failed", failure: turn.cancelFailure, disposition: "reusable" }
            : classified;
        // A steer Droid has queued or is running natively belongs to this t3 turn, so a clean
        // completion of an earlier native turn does not end it. Any other outcome does.
        if (
          outcome.kind === "completed" &&
          (turn.queuedSteers.size > 0 || turn.awaitingNative.size > 0)
        ) {
          return;
        }
        yield* settleNativeOutcome(state, turn, outcome);
      });

      const handleDiscardedSteers = Effect.fnUntraced(function* (
        state: DroidThreadState,
        turn: ActiveDroidTurn,
        notification: DroidNotification,
      ) {
        yield* reportDiscardedSteers(turn, dropDiscardedSteer(turn, notification));
        if (!turn.nativeSettled || turn.queuedSteers.size > 0 || turn.awaitingNative.size > 0) {
          return;
        }
        // Only a clean completion waits for steers, so that is the outcome the discard releases.
        // A Stop in flight ends it the way the interrupt would have.
        yield* settleNativeOutcome(state, turn, {
          kind: turn.mapper.interruptRequested ? "interrupted" : "completed",
          disposition: "reusable",
        });
      });

      /**
       * The frames of a `Task`: the call, the child session starting, and the result. Returns
       * whether the frame belonged to a Task, so the tool mapper never sees it.
       */
      const handleSubagentFrame = Effect.fnUntraced(function* (
        state: DroidThreadState,
        turn: ActiveDroidTurn,
        notification: DroidNotification,
      ) {
        const call = notification.type === "tool_call" ? droidTaskCall(notification) : undefined;
        if (call !== undefined) {
          state.subagents.set(
            call.toolUseId,
            noteDroidTaskCall(state.subagents.get(call.toolUseId), eventContext(state, turn), call),
          );
          return true;
        }
        if (
          notification.type !== "child_session_available" &&
          notification.type !== "tool_result"
        ) {
          return false;
        }
        const toolUseId = field(notification, "toolUseId");
        const known = Predicate.isString(toolUseId)
          ? state.subagents.get(toolUseId.trim())
          : undefined;
        // A result of any other tool is the mapper's, and a child session announces itself.
        if (known === undefined && notification.type === "tool_result") return false;
        const now = yield* DateTime.now;
        const ctx = eventContext(state, turn);
        const ordinal = turn.mapper.nextItemOrdinal;
        const stop = {
          interrupted: turn.mapper.interruptRequested,
          declined: known !== undefined && turn.mapper.declinedToolUseIds.has(known.toolUseId),
        };
        const update =
          notification.type === "child_session_available"
            ? launchDroidSubagent(
                known,
                ctx,
                notification,
                ordinal,
                now,
                {
                  appThread: turn.turnInput.appThread,
                  modelSelection: turn.turnInput.modelSelection,
                  number:
                    [...state.subagents.values()].filter(
                      (subagent) => subagent.surface !== undefined,
                    ).length + 1,
                },
                state.subagents.values(),
              )
            : known?.heldBy !== undefined
              ? settleDroppedDroidTaskResult(
                  known,
                  state.subagents.get(known.heldBy),
                  notification,
                  stop,
                  now,
                )
              : settleDroidTaskResult(known, ctx, notification, stop, ordinal, now);
        if (update !== undefined) yield* publishSubagents(state, turn, [update]);
        return true;
      });

      const wakeIsCurrent = (wake: DroidWake) =>
        pendingWake === wake && threadState === wake.state && !ended && !closing;

      /**
       * Kills the process a wake waits on, for a wake nobody will take: Droid would go on working
       * with nothing watching it. Runs under the event permit, so the end of the event stream is
       * handled after the wake is gone. Returns whether it killed.
       */
      const killWake = Effect.fnUntraced(function* (wake: DroidWake) {
        if (!wakeIsCurrent(wake)) return false;
        pendingWake = null;
        stopRequested = true;
        // Nothing more is sent to a process on its way out.
        ended = true;
        yield* Effect.uninterruptible(rpc.kill);
        return true;
      });

      /**
       * Stops the pending wake, if it is still this one, and returns once the session has
       * published that it stopped. The next turn opens a new session on a new process.
       */
      const stopPendingWake = Effect.fnUntraced(function* (wake: DroidWake) {
        const killed = yield* permit.withPermits(1)(killWake(wake));
        if (killed) yield* Deferred.await(eventsEnded);
      });

      /**
       * Stops the background Task subagents and commands a Stop must stop: Droid offers no way to
       * end one it has launched, so only the death of its process does. A turn still open is settled
       * first so the process end cannot report it as a crash; otherwise that end retires the
       * tasks. Runs under the event permit, like every kill here. Returns whether it killed.
       */
      const stopBackgroundTasks = Effect.fnUntraced(function* (state: DroidThreadState) {
        if (ended || closing || !hasBackgroundWork(state)) return false;
        const turn = state.activeTurn;
        stopRequested = true;
        // Nothing more is sent to a process on its way out, and a turn still open must read as
        // stopped by the stop rather than as a crash when the exit arrives.
        ended = true;
        // The kill is a process exit: a wake held for the process goes with it.
        pendingWake = null;
        if (turn !== null) {
          yield* finishTurn(state, turn, { kind: "interrupted", disposition: "reusable" });
        }
        yield* Effect.uninterruptible(rpc.kill);
        return true;
      });

      /**
       * A Stop with no turn to interrupt stops what runs on its own: a wake nobody will take,
       * and the background tasks that outlive their turns, each with its process. Returns once
       * the session has published how it stopped; the next turn opens a new process.
       */
      const stopUnownedWork = Effect.fnUntraced(function* () {
        const killed = yield* permit.withPermits(1)(
          Effect.suspend(() => {
            const wake = pendingWake;
            if (wake !== null) return killWake(wake);
            const state = threadState;
            return state === null ? Effect.succeed(false) : stopBackgroundTasks(state);
          }),
        );
        if (killed) yield* Deferred.await(eventsEnded);
      });

      /**
       * A native turn Droid starts on its own, once a background task has reported, has no t3 turn
       * to land in. The orchestrator is offered one; the events wait here until it starts it.
       */
      const armWake = Effect.fnUntraced(function* (
        state: DroidThreadState,
        nativeTurnId: string,
        notification: DroidNotification,
      ) {
        const appThreadId = state.providerThread.appThreadId;
        if (
          continuationRequests === undefined ||
          appThreadId == null ||
          ended ||
          closing ||
          stopRequested
        ) {
          yield* releaseBackgroundCommand(state, notification);
          return yield* logDebug(
            `Dropping the turn ${nativeTurnId} Droid started outside a turn: nothing can continue the thread with it.`,
          );
        }
        const wake: DroidWake = {
          state,
          nativeTurnId,
          entries: [{ kind: "notification", notification }],
          finished: false,
        };
        pendingWake = wake;
        yield* updateProviderSession("running", null);
        yield* continuationRequests.offer({
          threadId: appThreadId,
          providerThreadId: state.providerThread.id,
          driver: DROID_PROVIDER,
          detail: null,
          delivery: "adapter_buffered",
          dispatchIfCurrent: (dispatch) =>
            permit.withPermits(1)(
              Effect.suspend(() =>
                wakeIsCurrent(wake)
                  ? dispatch.pipe(
                      Effect.asSome,
                      Effect.tapError(() => killWake(wake)),
                    )
                  : Effect.succeedNone,
              ),
            ),
          clearIfCurrent: () => stopPendingWake(wake),
        });
      });

      /**
       * Activity while no turn runs. A report's turn is the one thing Droid may start by itself, so
       * it becomes a wake and what follows it joins it; anything else belongs to no turn and goes.
       */
      const handleIdleNotification = Effect.fnUntraced(function* (
        state: DroidThreadState,
        notification: DroidNotification,
      ) {
        const wake = pendingWake;
        if (wake !== null) {
          wake.entries.push({ kind: "notification", notification });
          if (
            notification.type === "agent_turn_completed" &&
            notification["turnId"] === wake.nativeTurnId
          ) {
            wake.finished = true;
            yield* updateProviderSession("ready", null);
          }
          return;
        }
        const wakeId = droidWakeMessageId(notification);
        if (wakeId !== undefined) return yield* armWake(state, wakeId, notification);
        // Droid flips its working state on its own account all the time; that is not activity.
        if (notification.type === "droid_working_state_changed") return;
        yield* logDebug(
          `Dropping a Droid ${notification.type} notification that arrived outside a turn.`,
        );
      });

      const handleNotification = Effect.fnUntraced(function* (notification: DroidNotification) {
        const state = threadState;
        if (state === null) return;
        if (notification.type === "session_compacted") state.feedbackLine = undefined;
        if (notification.type === "settings_updated") {
          known = withDroidReport(known, notification["settings"], { interactionMode: false });
          const approving = state.activeTurn?.approvedForSession ? state.activeTurn : null;
          const raised =
            approving === null
              ? undefined
              : droidRaisedRuntimeMode(asked.runtimePolicy.runtimeMode, notification["settings"]);
          if (approving !== null && raised !== undefined) {
            approving.approvedForSession = false;
            asked = { ...asked, runtimePolicy: { ...asked.runtimePolicy, runtimeMode: raised } };
            yield* emit({
              type: "runtime_mode.raised",
              driver: DROID_PROVIDER,
              threadId: state.providerThread.appThreadId ?? input.threadId,
              runtimeMode: raised,
            });
          }
          return;
        }
        if (notification.type === "spec_handoff_session_created") {
          // Only a `proceed_new_session*` reply starts one and t3 never sends it. The new session
          // is empty, so the thread keeps the session it has.
          const describeId = (value: unknown) => (Predicate.isString(value) ? value : "unknown");
          yield* logWarning(
            `Droid started session ${describeId(notification["newSessionId"])} for a spec handoff (${describeId(notification["specHandoffId"])}) from session ${boundNativeId()}; the thread stays on its own session.`,
          );
          return;
        }
        const turn = state.activeTurn;
        if (notification.type === "create_message") {
          if (turn !== null) followWakeAhead(turn, notification);
          // While idle the command stays listed until the wake it starts has a turn, which replays
          // this message: a thread that lists nothing in between can be settled under the wake.
          if (turn !== null) yield* releaseBackgroundCommand(state, notification);
          // Droid reports a finished background task as a message of its own, and does so while
          // idle as well: the task ended whether or not a turn is open to take the report.
          const completion = droidTaskCompletionOf(notification);
          if (completion !== undefined) {
            yield* settleBackgroundTask(state, completion);
            // A turn that is open takes the report into itself.
            if (turn !== null) return;
          }
        }
        if (turn === null) return yield* handleIdleNotification(state, notification);
        if (notification.type === "error") {
          const message = field(notification, "message");
          if (Predicate.isString(message) && message.trim().length > 0) {
            turn.errorMessage = redactor.text(message.trim()).slice(0, MAX_ERROR_MESSAGE_CHARS);
          }
          return;
        }
        if (notification.type === "agent_turn_completed") {
          const nativeTurnId = notification["turnId"];
          if (
            turn.nativeTurnId !== undefined &&
            nativeTurnId === turn.nativeTurnId &&
            !turn.nativeSettled
          ) {
            turn.nativeSettled = true;
          } else if (Predicate.isString(nativeTurnId) && turn.queuedSteers.delete(nativeTurnId)) {
            // A queued message runs only once the turn ahead of it is over, echoed or not.
            turn.nativeSettled = true;
          } else if (
            !Predicate.isString(nativeTurnId) ||
            !turn.awaitingNative.delete(nativeTurnId)
          ) {
            return;
          }
          return yield* handleCompletion(state, turn, notification);
        }
        if (notification.type === "queued_messages_discarded") {
          return yield* handleDiscardedSteers(state, turn, notification);
        }
        const backgroundIds = droidBackgroundProcessIds(notification);
        if (backgroundIds !== undefined) {
          let changed = false;
          for (const [taskId, task] of state.backgroundCommands) {
            // A Script that was waited on or stopped ends without a message of its own.
            if (task.kind === "background_task" && !backgroundIds.has(taskId)) {
              changed = state.backgroundCommands.delete(taskId) || changed;
            }
          }
          for (const id of backgroundIds) {
            if (state.backgroundCommands.has(id)) continue;
            const script = droidBackgroundScript(turn.mapper, eventContext(state, turn), id);
            if (script === undefined) continue;
            state.backgroundCommands.set(id, script);
            changed = true;
          }
          if (changed) yield* updateProviderThread(state, {});
          return;
        }
        if (yield* handleSubagentFrame(state, turn, notification)) return;
        if (notification.type === "create_message") {
          noteQueuedSteerStarted(turn, notification);
          const notice = usageLimitNoticeOf(notification, yield* DateTime.now);
          if (notice !== undefined) turn.usageLimit = notice;
        }
        const ctx = eventContext(state, turn);
        const startedCommand = droidBackgroundCommandStarted(turn.mapper, ctx, notification);
        const mapped = mapDroidNotification(turn.mapper, ctx, notification, yield* DateTime.now);
        if (mapped.unknownType !== undefined) {
          yield* logDebug(
            `Dropping a Droid notification of an unknown type: ${mapped.unknownType}`,
          );
          return;
        }
        const answeredBy = mapped.state.assistantModel?.modelId;
        const requested = mapped.state.requestedModel;
        if (answeredBy !== undefined && mapped.state.reroutedModels.has(answeredBy)) {
          // Droid keeps the model it rerouted to for the session and sends no `settings_updated`.
          known = { ...known, modelId: answeredBy };
          if (mapped.state.coreSwitchNotice && requested !== undefined && !requested.router) {
            coreHold = { requestedModelId: requested.modelId, modelId: answeredBy };
          }
        } else if (answeredBy !== undefined && answeredBy === coreHold?.requestedModelId) {
          // Standard usage reset and Droid went back to the thread's model by itself.
          known = { ...known, modelId: answeredBy };
          coreHold = undefined;
        }
        turn.mapper = mapped.state;
        yield* emitMapped(state, mapped.events);
        if (startedCommand !== undefined) {
          state.backgroundCommands.set(startedCommand.taskId, startedCommand);
          yield* updateProviderThread(state, {});
        }
        if (notification.type === "tool_call") {
          yield* projectTodoList(state, turn, field(notification, "toolUse"));
        }
        for (const { toolUse } of droidScriptCalls(notification)) {
          yield* projectTodoList(state, turn, toolUse);
        }
      });

      /** A TodoWrite call also becomes the thread's todo list, which clients track as tasks. */
      const projectTodoList = Effect.fnUntraced(function* (
        state: DroidThreadState,
        turn: ActiveDroidTurn,
        toolUse: unknown,
      ) {
        const sourceId = field(toolUse, "id");
        if (field(toolUse, "name") !== "TodoWrite" || !Predicate.isString(sourceId)) return;
        const steps = droidTodoSteps(field(toolUse, "input"));
        if (steps.length === 0) return;
        const planId =
          turn.mapper.todoLists.get(sourceId)?.planId ??
          (yield* idAllocator.allocate.plan({
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            driver: DROID_PROVIDER,
          }));
        const mapped = mapDroidTodoList(
          turn.mapper,
          eventContext(state, turn),
          { planId, sourceId, steps, previous: state.latestTodoList },
          yield* DateTime.now,
        );
        turn.mapper = mapped.state;
        state.latestTodoList = mapped.plan;
        yield* emitMapped(state, mapped.events);
      });

      const projectProposedPlan = Effect.fnUntraced(function* (
        state: DroidThreadState,
        turn: ActiveDroidTurn,
        sourceId: string,
        markdown: string,
      ) {
        const planId = yield* idAllocator.allocate.plan({
          threadId: turn.turnInput.threadId,
          runId: turn.turnInput.runId,
          driver: DROID_PROVIDER,
        });
        const mapped = mapDroidProposedPlan(
          turn.mapper,
          eventContext(state, turn),
          { planId, sourceId, markdown, previous: state.latestPlan },
          yield* DateTime.now,
        );
        turn.mapper = mapped.state;
        state.latestPlan = mapped.plan;
        yield* emitMapped(state, mapped.events);
      });

      /**
       * t3 captures the plan as a proposal and cancels the request without asking the user, so
       * Droid finishes the turn in spec mode and implementing is a later turn of the user's
       * choosing. No `proceed_*` option is ever sent: `proceed_new_session*` would move Droid to
       * a session t3 does not follow.
       */
      const answerExitSpecMode = Effect.fnUntraced(function* (
        state: DroidThreadState | null,
        turn: ActiveDroidTurn | null,
        inboundId: string,
        request: DroidApprovalRequest,
        params: unknown,
      ) {
        // The cancel leaves Droid in spec mode, so the next turn that wants auto must send it.
        known = { ...known, interactionMode: "spec" };
        if (state !== null && turn !== null) {
          const markdown = droidExitSpecModePlan(params);
          if (markdown === undefined) {
            yield* logWarning(
              "Droid sent an exit_spec_mode request without a plan; cancelling it.",
            );
          } else {
            // The reply must go out whatever happens to the projection.
            yield* projectProposedPlan(
              state,
              turn,
              request.toolUseIds[0] ?? inboundId,
              markdown,
            ).pipe(
              Effect.catchCause((cause) =>
                logWarning(`Droid's plan could not be projected: ${Cause.pretty(cause)}`),
              ),
            );
          }
          // Droid reports the cancelled ExitSpecMode as an error result; that is the plan being
          // held for the user, not a failed tool.
          turn.mapper = {
            ...turn.mapper,
            declinedToolUseIds: new Set([...turn.mapper.declinedToolUseIds, ...request.toolUseIds]),
          };
        } else {
          yield* logDebug("Cancelling a Droid exit_spec_mode request that arrived outside a turn.");
        }
        yield* rpc.respond(inboundId, { selectedOption: DROID_CANCEL_OPTION }).pipe(Effect.ignore);
      });

      const handleInbound = Effect.fnUntraced(function* (
        event: Extract<DroidRpcEvent, { readonly _tag: "Request" }>,
      ) {
        const state = threadState;
        const turn = state?.activeTurn ?? null;
        const reply = (result: unknown) => rpc.respond(event.id, result).pipe(Effect.ignore);
        // A request the wake raises is shown by the turn that takes the wake, and Droid waits for it.
        const holdForWake = () => {
          if (turn !== null || pendingWake === null) return false;
          pendingWake.entries.push({ kind: "request", event });
          return true;
        };
        switch (event.method) {
          case "droid.pick_options":
            // No t3 surface offers a list pick, so Droid is told it was declined.
            return yield* reply(DROID_PICK_OPTIONS_CANCELLED);
          case "droid.ask_user": {
            const request = droidUserInputRequest(event.params);
            if (request.native.length === 0) return yield* reply(DROID_ASK_USER_CANCELLED);
            if (holdForWake()) return;
            if (state === null || turn === null) return yield* reply(DROID_ASK_USER_CANCELLED);
            return yield* openRequest(state, turn, event.id, { type: "user_input", request });
          }
          case "droid.request_permission": {
            const request = droidApprovalRequest(event.params);
            if (request.confirmationType === DROID_EXIT_SPEC_MODE) {
              if (holdForWake()) return;
              return yield* answerExitSpecMode(state, turn, event.id, request, event.params);
            }
            if (request.confirmationType === "ask_user") {
              // Droid has only been seen asking questions through `droid.ask_user`.
              yield* logWarning(
                "Droid sent a permission request with confirmationType ask_user; cancelling it.",
              );
              return yield* reply({ selectedOption: DROID_CANCEL_OPTION });
            }
            if (holdForWake()) return;
            if (state === null || turn === null) {
              yield* logDebug("Cancelling a Droid permission request that arrived outside a turn.");
              return yield* reply({ selectedOption: request.cancelOptionId });
            }
            return yield* openRequest(state, turn, event.id, { type: "permission", request });
          }
        }
      });

      /** Moves a turn's quiet window to now, and wakes the watchdog so it re-times its wait. */
      const noteActivity = Effect.fnUntraced(function* (turn: ActiveDroidTurn) {
        turn.lastActivityMs = yield* Clock.currentTimeMillis;
        const previous = turn.activity;
        turn.activity = yield* Deferred.make<void>();
        yield* Deferred.succeed(previous, undefined);
      });

      const handleEvent = Effect.fnUntraced(function* (event: DroidRpcEvent) {
        // Anything Droid sends, of whatever session, shows it is alive.
        const active = threadState?.activeTurn;
        if (active != null) yield* noteActivity(active);
        if (event._tag === "Request") return yield* handleInbound(event);
        const bound = boundNativeId();
        if (bound === undefined || (event.sessionId !== undefined && event.sessionId !== bound)) {
          return;
        }
        yield* handleNotification(event.notification);
      });

      const handleEnd = (child: typeof process, cause: Cause.Cause<unknown> | undefined) =>
        permit
          .withPermits(1)(
            Effect.gen(function* () {
              if (child !== process) return;
              ended = true;
              // Whatever the wake held died with the process, and its offer is no longer current.
              pendingWake = null;
              const state = threadState;
              const turn = state?.activeTurn ?? null;
              if (state !== null && turn !== null) {
                yield* finishTurn(
                  state,
                  turn,
                  processExitOutcome(closing, "Droid process exited unexpectedly."),
                );
              }
              const deliberate = closing || stopRequested;
              // Background tasks end with the process, a deliberate stop included. A turn that
              // was open has retired them already; this covers the process dying while idle.
              if (state !== null) {
                yield* retireBackground(state, deliberate ? "interrupted" : "failed");
              }
              if (cause !== undefined && !deliberate) {
                yield* logWarning(`Droid process ended: ${Cause.pretty(cause)}`);
              }
              if (deliberate) {
                yield* updateProviderSession("stopped", stopReason);
                yield* Queue.end(events);
              } else {
                yield* updateProviderSession("error", "Droid process exited unexpectedly.");
                yield* Queue.fail(
                  events,
                  new ProviderAdapter.ProviderAdapterEventStreamError({
                    driver: DROID_PROVIDER,
                    providerSessionId: input.providerSessionId,
                    cause,
                  }),
                );
              }
            }),
          )
          .pipe(
            Effect.ensuring(
              Effect.suspend(() =>
                child === process ? Deferred.succeed(eventsEnded, undefined) : Effect.void,
              ),
            ),
          );

      const pump = (child: typeof process) =>
        child.rpc.events.pipe(
          Stream.runForEach((event) =>
            permit.withPermits(1)(
              Effect.suspend(() =>
                child !== process
                  ? Effect.void
                  : handleEvent(event).pipe(
                      Effect.catchCauseIf(
                        (cause) => !Cause.hasInterruptsOnly(cause),
                        (cause) =>
                          logWarning(`Droid event handling failed: ${Cause.pretty(cause)}`),
                      ),
                    ),
              ),
            ),
          ),
          Effect.matchCauseEffect({
            onSuccess: () => handleEnd(child, undefined),
            onFailure: (cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.void : handleEnd(child, cause),
          }),
          Effect.interruptible,
          Effect.forkIn(child.scope),
        );
      const watchProcess = Effect.fnUntraced(function* (child: typeof process) {
        yield* pump(child);
        // Close before stopping the pump so it can publish the end of the current process.
        yield* Scope.addFinalizer(
          child.scope,
          Effect.suspend(() => {
            if (child === process) closing = true;
            return child.rpc.close;
          }).pipe(Effect.ignore),
        );
      });
      yield* watchProcess(process);

      /**
       * Sends one full settings frame. `known` takes the frame first so the echoes Droid sends for
       * this very frame refine it rather than race it; a frame that fails leaves nothing known, so
       * the next turn sends the settings again.
       */
      const sendSettings = (settings: DroidSessionSettings) => {
        known = droidSettingsParams(settings);
        settingsOwed = false;
        const disabledToolIds = owedDisabledToolIds;
        return request("droid.update_session_settings", {
          ...droidSettingsParams(settings),
          ...(disabledToolIds === undefined ? {} : { disabledToolIds }),
        }).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              known = {};
            }),
          ),
          Effect.tap(() =>
            Effect.sync(() => {
              if (owedDisabledToolIds === disabledToolIds) owedDisabledToolIds = undefined;
            }),
          ),
          Effect.tap(() => measureContextLimits()),
        );
      };

      const readContextLimit = (method: string, key: string) =>
        rpc.request(method, {}, { timeout: CONTEXT_STATS_TIMEOUT }).pipe(
          Effect.tapError((error) =>
            logDebug(`Droid did not answer ${method}: ${describeFailure(error)}`),
          ),
          Effect.option,
          Effect.map((answer) => {
            const value = Option.isSome(answer) ? field(answer.value, key) : undefined;
            return Predicate.isNumber(value) && Number.isInteger(value) && value > 0
              ? value
              : undefined;
          }),
        );

      /**
       * The model list carries no limits, so this asks once per model: `get_context_stats.limit`
       * is the model's input window, `get_context_breakdown.contextBudget` where Droid compacts.
       */
      const measureContextLimits = Effect.fnUntraced(function* () {
        const modelId = known.modelId;
        if (modelId === undefined || contextLimits.has(modelId) || ended) return;
        const window = yield* readContextLimit("droid.get_context_stats", "limit");
        const autoCompactThreshold = yield* readContextLimit(
          "droid.get_context_breakdown",
          "contextBudget",
        );
        contextLimits.set(modelId, {
          ...(window === undefined ? {} : { window }),
          ...(autoCompactThreshold === undefined ? {} : { autoCompactThreshold }),
        });
      });

      const withCoreHold = (settings: DroidSessionSettings): DroidSessionSettings =>
        coreHold !== undefined &&
        !settings.router &&
        settings.modelId === coreHold.requestedModelId &&
        known.modelId === coreHold.modelId
          ? { ...settings, modelId: coreHold.modelId, reasoningEffort: undefined }
          : settings;

      /** The settings a turn or thread asks for, against the models the session reported. Records the ask. */
      const desiredSettings = (
        policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
        modelSelection: ProviderAdapter.ProviderAdapterTurnInput["modelSelection"],
      ) => {
        asked = { runtimePolicy: policy, modelSelection };
        return droidSessionSettings({
          runtimeMode: policy.runtimeMode,
          interactionMode: policy.interactionMode,
          modelSelection,
          models,
        });
      };

      /** Droid takes autonomy changes mid-turn, so a new mode applies to the work in flight. */
      const setRuntimeMode = Effect.fnUntraced(function* (
        providerThread: OrchestrationV2ProviderThread,
        runtimeMode: ProviderAdapter.ProviderAdapterRuntimePolicy["runtimeMode"],
      ) {
        const state = threadState;
        if (state === null || state.providerThread.id !== providerThread.id || ended || closing) {
          return;
        }
        const desired = withCoreHold(
          desiredSettings({ ...asked.runtimePolicy, runtimeMode }, asked.modelSelection),
        );
        if (settingsOwed || !droidHoldsSettings(known, desired)) yield* sendSettings(desired);
      }, restartGate.withPermits(1));

      /** A session answered `initialize_session`: it holds what was sent, as Droid reports it. */
      const noteStartedSession = (sent: DroidSessionSettings, result: unknown) => {
        models = droidModelCatalog(result) ?? models;
        known = withDroidReport(droidSettingsParams(sent), field(result, "settings"), {
          interactionMode: true,
        });
        settingsOwed = false;
        owedDisabledToolIds = undefined;
      };

      /**
       * A session answered `load_session`. Droid reports what the stored session holds, but the load
       * took no settings, so one full frame still follows before the next message.
       */
      const noteLoadedSession = (result: unknown) => {
        models = droidModelCatalog(result) ?? models;
        known = withDroidReport({}, field(result, "settings"), { interactionMode: true });
        settingsOwed = true;
        // A stored session keeps the tools it was created with, and `load_session` would replace
        // its whole list, so the owed frame adds the subagent tools to what the session reports.
        owedDisabledToolIds = options.settings.hideBuiltInSubagents
          ? droidDisabledToolIdsWithSubagents(field(field(result, "settings"), "disabledToolIds"))
          : undefined;
      };

      /** Opens a new Droid session carrying `settings` and makes it the thread's session. */
      const startSession = Effect.fnUntraced(function* (
        settings: DroidSessionSettings,
        row: OrchestrationV2ProviderThread | undefined,
        appThreadId: OrchestrationV2ProviderThread["appThreadId"],
        memory: string | undefined,
      ) {
        const servers = yield* t3McpServers(appThreadId);
        const identity = Option.getOrElse(yield* readIdentity(appThreadId), () => "");
        const result = yield* request("droid.initialize_session", {
          machineId: "default",
          cwd,
          ...droidSettingsParams(settings),
          ...(options.settings.hideBuiltInSubagents
            ? { disabledToolIds: [...DROID_SUBAGENT_TOOL_IDS] }
            : {}),
          ...servers,
          systemPrompt: droidSystemPrompt("mcpServers" in servers, memory, identity),
        });
        const sessionId = field(result, "sessionId");
        if (!Predicate.isString(sessionId) || sessionId.length === 0) {
          return yield* protocolError("initialize_session returned no sessionId");
        }
        const at = yield* DateTime.now;
        const providerThread = privateMark(bindThread(sessionId, row, appThreadId, at));
        const state: DroidThreadState = {
          providerThread,
          identity,
          activeTurn: null,
          history: [],
          latestPlan: undefined,
          latestTodoList: undefined,
          subagents: new Map(),
          backgroundCommands: new Map(),
        };
        noteStartedSession(settings, result);
        yield* measureContextLimits();
        sessionUsage = DROID_ZERO_COUNTS;
        if (threadState !== null) yield* retireBackground(threadState, "interrupted");
        threadState = state;
        yield* emit({
          type: "provider_thread.updated",
          driver: DROID_PROVIDER,
          providerThread,
        });
        return state;
      });

      /**
       * Makes a session Droid has loaded the thread's session. The thread keeps its provider thread
       * id and takes `nativeId` as its ref. `appliedIdentity` is what the load wrote into it.
       */
      const adoptLoadResult = Effect.fnUntraced(function* (
        nativeId: string,
        row: OrchestrationV2ProviderThread,
        appThreadId: OrchestrationV2ProviderThread["appThreadId"],
        result: unknown,
        appliedIdentity?: string,
      ) {
        const at = yield* DateTime.now;
        const providerThread = privateMark(bindThread(nativeId, row, appThreadId, at));
        const state: DroidThreadState = {
          providerThread,
          identity: appliedIdentity ?? loadedIdentity(result),
          activeTurn: null,
          history: visibleDroidHistory(field(field(result, "session"), "messages")),
          latestPlan: undefined,
          latestTodoList: undefined,
          subagents: new Map(),
          backgroundCommands: new Map(),
        };
        noteLoadedSession(result);
        yield* measureContextLimits();
        sessionUsage = undefined;
        if (threadState !== null) yield* retireBackground(threadState, "interrupted");
        threadState = state;
        yield* emit({
          type: "provider_thread.updated",
          driver: DROID_PROVIDER,
          providerThread,
        });
        return { state, result };
      });
      /**
       * Loads a stored session and adopts it, so this is how a resume and a rewind both land.
       * The state is replaced only once the load has succeeded.
       */
      const adoptSessionLoaded = Effect.fnUntraced(function* (
        nativeId: string,
        row: OrchestrationV2ProviderThread,
        appThreadId: OrchestrationV2ProviderThread["appThreadId"],
        identity?: string,
      ) {
        const { result, applied } = yield* (
          identity === undefined
            ? loadSession(nativeId, appThreadId).pipe(
                Effect.map((result) => ({ result, applied: false })),
              )
            : loadSessionWithIdentity(nativeId, appThreadId, identity)
        ).pipe(
          Effect.tapError((error) =>
            logWarning(`Droid could not load session ${nativeId}: ${describeFailure(error)}`),
          ),
        );
        return yield* adoptLoadResult(
          nativeId,
          row,
          appThreadId,
          result,
          applied ? identity : undefined,
        );
      });
      const adoptSession = (
        ...args: Parameters<typeof adoptSessionLoaded>
      ): Effect.Effect<
        DroidThreadState,
        Effect.Error<ReturnType<typeof adoptSessionLoaded>>,
        Effect.Services<ReturnType<typeof adoptSessionLoaded>>
      > => adoptSessionLoaded(...args).pipe(Effect.map(({ state }) => state));

      /** Records the thread as private before anything private reaches the process. */
      const markThreadPrivate = Effect.fnUntraced(function* (threadId: ThreadId) {
        if (threadPrivate) return;
        threadPrivate = true;
        yield* stateFiles(
          DroidPrivateThreads.markPrivateThread(host.paths.stateDir, threadId),
        ).pipe(
          Effect.catch((error) =>
            logWarning(
              `Droid could not save thread ${threadId} as private: ${describeFailure(error)}`,
            ),
          ),
        );
      });

      /** Moves the runtime to `next` and closes the process it leaves. */
      const switchProcess = Effect.fnUntraced(function* (next: typeof process) {
        const previous = process;
        process = next;
        rpc = process.rpc;
        yield* previous.rpc.close;
        yield* Scope.close(previous.scope, Exit.void);
        yield* watchProcess(process);
      });
      /** Moves the runtime to a new process started with or without the privacy flags. */
      const replaceProcess = (privateRun: boolean) =>
        openProcess(privateRun).pipe(Effect.flatMap(switchProcess));

      /** For a session about to be created or loaded while none is bound. */
      const matchProcessPrivacy = (privateRun: boolean) =>
        process.privateRun === privateRun
          ? Effect.void
          : restartGate.withPermits(1)(Effect.uninterruptible(replaceProcess(privateRun)));

      const ensureThread = Effect.fnUntraced(function* (
        threadInput: ProviderAdapter.ProviderAdapterEnsureThreadInput,
      ) {
        if (ended) return yield* protocolError("The Droid process has exited");
        if (threadState?.activeTurn != null) {
          return yield* protocolError("Cannot start a Droid session while a turn is active");
        }
        if (pendingWake !== null) {
          // The thread the wake belongs to is the one being asked for, so there is nothing to replace.
          const waiting = pendingWake.state;
          if (
            waiting === threadState &&
            waiting.providerThread.appThreadId === threadInput.threadId &&
            (threadInput.existingProviderThread === undefined ||
              threadInput.existingProviderThread.nativeThreadRef?.nativeId === boundNativeId())
          ) {
            return waiting.providerThread;
          }
          return yield* protocolError("Cannot start a Droid session while a wake is pending");
        }
        if (threadState !== null) yield* retireBackground(threadState, "interrupted");
        threadState = null;
        known = {};
        if (threadInput.existingProviderThread?.isPrivate === true) {
          yield* markThreadPrivate(threadInput.threadId);
        }
        yield* matchProcessPrivacy(
          threadPrivate || (yield* modelIsPrivate(threadInput.modelSelection)),
        );
        const settings = desiredSettings(threadInput.runtimePolicy, threadInput.modelSelection);
        const state = yield* startSession(
          settings,
          threadInput.existingProviderThread,
          threadInput.threadId,
          threadInput.runtimePolicy.memory,
        );
        return state.providerThread;
      });

      const resumeThread = Effect.fnUntraced(function* (
        row: OrchestrationV2ProviderThread,
        appThreadId: OrchestrationV2ProviderThread["appThreadId"],
      ) {
        const nativeId = row.nativeThreadRef?.nativeId;
        if (nativeId === undefined || nativeId === null) {
          return yield* protocolError("The provider thread has no Droid session to resume");
        }
        if (ended) return yield* protocolError("The Droid process has exited");
        const current = threadState;
        if (current !== null && boundNativeId() === nativeId) return current.providerThread;
        if (current?.activeTurn != null) {
          return yield* protocolError("Cannot resume a Droid session while a turn is active");
        }
        if (pendingWake !== null) {
          return yield* protocolError("Cannot resume a Droid session while a wake is pending");
        }
        if (current !== null) yield* retireBackground(current, "interrupted");
        threadState = null;
        known = {};
        if (row.isPrivate === true) yield* markThreadPrivate(appThreadId ?? input.threadId);
        if (threadPrivate) yield* matchProcessPrivacy(true);
        const identity = yield* readIdentity(appThreadId);
        const state = yield* adoptSession(
          nativeId,
          row,
          appThreadId,
          Option.getOrUndefined(identity),
        );
        return state.providerThread;
      });

      /**
       * A restart only for T3's tools must not cost the turn, so the new process loads the session
       * before the old one is closed. The load stays interruptible: Stop has to end one that hangs.
       */
      const restartForT3Tools = Effect.fnUntraced(function* (
        sessionId: string,
        row: OrchestrationV2ProviderThread,
        threadId: ThreadId,
      ) {
        yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const loaded = yield* openProcess(process.privateRun).pipe(
              Effect.flatMap((next) =>
                restore(
                  t3McpServers(threadId, next).pipe(
                    Effect.flatMap((servers) =>
                      next.rpc.request("droid.load_session", {
                        sessionId,
                        loadAllMessages: true,
                        ...servers,
                      }),
                    ),
                  ),
                ).pipe(
                  Effect.tap(() => noteSessionOpened(next)),
                  Effect.map((result) => ({ next, result })),
                  Effect.onError(() => Scope.close(next.scope, Exit.void)),
                  // A Stop is not a try, so the next turn may restart again.
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      t3McpRestart = "unused";
                    }),
                  ),
                ),
              ),
              Effect.catch((error) =>
                logWarning(
                  `Droid could not reload the session in a new process, so this turn runs without T3 tools: ${describeFailure(error)}`,
                ).pipe(Effect.as(undefined)),
              ),
            );
            if (loaded === undefined) return;
            yield* switchProcess(loaded.next);
            yield* adoptLoadResult(sessionId, row, threadId, loaded.result);
          }),
        );
      });

      /**
       * Restarts the process before a turn when the thread's identity changed, the turn needs the
       * other privacy flags, or the process never got T3's tools, and reloads the session there. A
       * private turn never runs in a process started without the flags: when that restart cannot
       * happen, the turn fails.
       */
      const refreshProcess = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterTurnInput,
        privateRun: boolean,
        continuation: boolean,
      ) {
        const current = threadState;
        const nativeId = current?.providerThread.nativeThreadRef?.nativeId;
        if (
          current === null ||
          nativeId == null ||
          nativeId !== turnInput.providerThread.nativeThreadRef?.nativeId ||
          ended ||
          closing ||
          continuation
        )
          return;
        const mustAddFlags = privateRun && !process.privateRun;
        // Only a thread that never ran private goes back to a process without the flags.
        const privacyChange = mustAddFlags || (!privateRun && !threadPrivate && process.privateRun);
        if (current.activeTurn !== null || hasBackgroundWork(current) || pendingWake !== null) {
          if (!mustAddFlags) return;
          return yield* protocolError(
            "Droid cannot restart with telemetry and cloud sync off while this thread has work running. Wait for it to finish or stop it, then send again.",
          );
        }
        const desired = yield* readIdentity(turnInput.threadId);
        const identity =
          Option.isSome(desired) &&
          current.identity !== desired.value &&
          (yield* verifySessionIdentitySettings(droidHome, nativeId).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, pathService),
            Effect.as(true),
            Effect.catch((error) =>
              logWarning(
                `Droid could not update session identity for ${nativeId}: ${describeFailure(error)}`,
              ).pipe(Effect.as(false)),
            ),
          ))
            ? desired.value
            : undefined;
        const mcpFailure = yield* failedT3McpConnection(turnInput.threadId);
        const toolsOnly = !privacyChange && identity === undefined;
        if (toolsOnly) {
          if (mcpFailure === undefined) return;
          // Nobody asked for this restart, so it must not take the agent's dev server with it.
          if (
            host.hasAgentServerForThreads !== undefined &&
            (yield* host
              .hasAgentServerForThreads(new Set([input.threadId]))
              .pipe(
                Effect.catchDefect((defect) =>
                  logWarning(
                    `Droid could not check for servers it started: ${describeFailure(defect)}`,
                  ).pipe(Effect.as(true)),
                ),
              ))
          ) {
            return yield* logDebug(
              `Droid has no T3 tools (it ${mcpFailure}), but a server it started may be running, so its process is kept.`,
            );
          }
        }

        yield* restartGate.withPermits(1)(
          Effect.gen(function* () {
            if (ended || closing) return;
            if (mcpFailure !== undefined) {
              t3McpRestart = "tried";
              if (process.t3Mcp.given !== undefined) process.t3Mcp.given.failed = mcpFailure;
              yield* logWarning(
                `Droid has no T3 tools (it ${mcpFailure}), so this thread gets a new Droid process.`,
              );
            }
            if (toolsOnly) {
              return yield* restartForT3Tools(nativeId, current.providerThread, turnInput.threadId);
            }
            yield* Effect.uninterruptible(
              Effect.gen(function* () {
                const restarted = yield* replaceProcess(
                  privacyChange ? privateRun : process.privateRun,
                ).pipe(
                  Effect.as(true),
                  Effect.catch((error) =>
                    mustAddFlags
                      ? Effect.fail(error)
                      : logWarning(
                          `Droid could not start a new process before this turn: ${describeFailure(error)}`,
                        ).pipe(Effect.as(false)),
                  ),
                );
                if (!restarted) return;
                yield* adoptSession(
                  nativeId,
                  current.providerThread,
                  turnInput.threadId,
                  identity,
                ).pipe(
                  Effect.onError(() =>
                    Effect.sync(() => {
                      stopRequested = true;
                      ended = true;
                    }).pipe(Effect.andThen(Effect.suspend(() => rpc.close))),
                  ),
                );
              }),
            );
          }),
        );
      }, permit.withPermits(1));

      /**
       * Droid 1.33 decodes every inline image as PNG, JPEG, or GIF before anything else, so any other
       * type fails the whole turn. macOS converts it with the built-in `sips`.
       */
      const convertImageToPng = Effect.fnUntraced(
        function* (source: string) {
          if (platform !== "darwin") {
            return yield* protocolError("Converting an image needs macOS sips");
          }
          const directory = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3-droid-image-",
          });
          const target = pathService.join(directory, "image.png");
          const child = yield* spawner.spawn(
            ChildProcess.make("/usr/bin/sips", ["-s", "format", "png", source, "--out", target], {
              stdin: "ignore",
            }),
          );
          const [, stderr, exitCode] = yield* Effect.all(
            [
              Stream.runDrain(child.stdout),
              child.stderr.pipe(
                Stream.decodeText(),
                Stream.runFold(
                  () => "",
                  (text, chunk) => text + chunk,
                ),
              ),
              child.exitCode,
            ],
            { concurrency: "unbounded" },
          );
          if (exitCode !== 0) {
            return yield* protocolError(`sips exited with ${exitCode}: ${stderr.trim()}`);
          }
          return yield* fileSystem.readFile(target);
        },
        Effect.scoped,
        // Outside the scope: a timeout interrupts it, which kills a hung sips and removes the directory.
        Effect.timeout("30 seconds"),
      );

      const resolvePromptPayload = Effect.fnUntraced(function* (
        text: string,
        attachments: ReadonlyArray<ChatAttachment>,
      ) {
        const images: Array<{ type: "base64"; data: string; mediaType: string }> = [];
        const notes: Array<string> = [];
        const message = yield* providerMessageTextWithAttachmentPaths({
          text,
          attachments,
          resolveAttachmentPath: host.resolveAttachmentPath,
          resolveExtractedTextPath: host.resolveExtractedTextPath,
        });
        for (const attachment of attachments) {
          const path = host.resolveAttachmentPath(attachment);
          if (path === null) continue;
          // A file holding an image, such as the full-size original kept beside a browser-shrunk copy, goes by path only.
          if (attachment.type !== "image") continue;
          if (DROID_INLINE_IMAGE_TYPES.has(attachment.mimeType.toLowerCase())) {
            const bytes = yield* fileSystem.readFile(path);
            images.push({
              type: "base64",
              data: Buffer.from(bytes).toString("base64"),
              mediaType: attachment.mimeType,
            });
            continue;
          }
          const png = yield* convertImageToPng(path).pipe(
            Effect.asSome,
            Effect.catch((error) =>
              logWarning(
                `Droid could not convert image "${attachment.name}" (${attachment.mimeType}) to PNG; sending its path only: ${describeFailure(error)}`,
              ).pipe(Effect.as(Option.none<Uint8Array>())),
            ),
          );
          if (Option.isSome(png)) {
            images.push({
              type: "base64",
              data: Buffer.from(png.value).toString("base64"),
              mediaType: "image/png",
            });
          } else {
            notes.push(
              `[Image "${attachment.name}" could not be attached inline; read it from its saved path above.]`,
            );
          }
        }
        return { text: [message, ...notes].join("\n\n"), images };
      });

      /**
       * Hands a taken wake's events to the turn that now owns it, as if they had just arrived. The
       * turn may end part-way (a finished wake), and what follows then is idle activity again.
       */
      const replayWake = Effect.fnUntraced(function* (wake: DroidWake) {
        pendingWake = null;
        for (const entry of wake.entries) {
          yield* (
            entry.kind === "notification"
              ? handleNotification(entry.notification)
              : handleInbound(entry.event)
          ).pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) => logWarning(`Droid event handling failed: ${Cause.pretty(cause)}`),
            ),
          );
        }
      });

      /** Droid may be quiet while it runs a tool or a subagent, or while t3 owes it an answer. */
      const awaitsQuietWork = (state: DroidThreadState, turn: ActiveDroidTurn) =>
        pendingRequests.size > 0 ||
        [...turn.mapper.tools.values()].some((tool) => !tool.completed) ||
        [...state.subagents.values()].some(
          (subagent) =>
            !subagent.background &&
            subagent.providerTurnId === turn.providerTurn.id &&
            (subagent.heldBy === undefined
              ? subagent.status === "pending" || subagent.status === "running"
              : // An awaited launch Droid dropped returns once the subagent running its child ends.
                state.subagents.get(subagent.heldBy)?.status === "running"),
        );

      /**
       * Asks Droid to cancel the turn, and tells whether the turn ended in time. Run it off the
       * permit: the completion that answers needs it. Droid acts on an interrupt it reads late too,
       * so `cancelFailure` stays set.
       */
      const cancelTurn = (turn: ActiveDroidTurn) =>
        rpc.request("droid.interrupt_session", {}, { timeout: WATCHDOG_INTERRUPT_TIMEOUT }).pipe(
          Effect.andThen(Deferred.await(turn.finished)),
          Effect.timeoutOption(WATCHDOG_INTERRUPT_TIMEOUT),
          Effect.map(Option.isSome),
          Effect.orElseSucceed(() => false),
        );

      /**
       * Ends a turn Droid has gone silent on as failed. A kill takes background work along, so with
       * any listed Droid is first asked, once, to cancel just the turn. Otherwise the thread is
       * broken and Droid killed, so it cannot go on unwatched. Returns whether the turn ended.
       */
      const expireTurn = Effect.fnUntraced(function* (
        state: DroidThreadState,
        turn: ActiveDroidTurn,
      ) {
        const expire = permit.withPermits(1)(
          Effect.gen(function* () {
            if (state.activeTurn !== turn || ended || closing) return true;
            const now = yield* Clock.currentTimeMillis;
            if (
              awaitsQuietWork(state, turn) ||
              now - turn.lastActivityMs < INACTIVITY_LIMIT_MILLIS
            ) {
              return false;
            }
            const message = "Droid stopped responding, so the turn was ended.";
            yield* logWarning(
              `${message} It had been silent for ${Math.round((now - turn.lastActivityMs) / 60_000)} minutes.`,
            );
            const failure = makeProviderFailure({
              message,
              class: "transport_error",
              code: "inactivity_timeout",
              retryable: false,
            });
            if (hasBackgroundWork(state) && turn.cancelFailure?.code !== failure.code) {
              turn.cancelFailure = failure;
              return "cancel" as const;
            }
            stopRequested = true;
            stopReason = message;
            // The terminal goes out first: the process end that follows the kill finds no turn.
            yield* settleTurn(state, turn, { kind: "failed", failure, disposition: "broken" });
            yield* rpc
              .request("droid.interrupt_session", {}, { timeout: WATCHDOG_INTERRUPT_TIMEOUT })
              .pipe(Effect.ignore);
            yield* Effect.uninterruptible(rpc.kill);
            return true;
          }),
        );
        const expired = yield* expire;
        if (expired !== "cancel") return expired;
        return (yield* cancelTurn(turn)) || (yield* expire) === true;
      });

      /**
       * Ends a turn silently waiting out a long 429 as a usage limit, so limit recovery resumes it.
       * Droid's own retry must not run beside that, so Droid is killed. A kill takes background work
       * along: with any listed, the turn ends only once Droid confirms a cancel. Returns whether it
       * ended.
       */
      const expireRateLimitedTurn = Effect.fnUntraced(function* (
        state: DroidThreadState,
        turn: ActiveDroidTurn,
        quietSince: number,
      ) {
        const sessionId = boundNativeId();
        if (sessionId == null) return false;
        // Read off the permit: the tail is megabytes, and Droid's events must not wait on it.
        const logText = yield* readDroidLogTail(fileSystem, droidLogPath(pathService, droidHome));
        if (logText === undefined) return false;
        const waitingUntilMs = yield* permit.withPermits(1)(
          Effect.gen(function* () {
            if (state.activeTurn !== turn || ended || closing) return true;
            if (turn.lastActivityMs !== quietSince || awaitsQuietWork(state, turn)) return false;
            const wait = droidLongRateLimitWait(logText, sessionId, {
              nowMs: yield* Clock.currentTimeMillis,
              notBeforeMs: turn.startedAtMs,
              minRemainingMs: LONG_RATE_LIMIT_WAIT_MILLIS,
            });
            if (wait === undefined) return false;
            const resetAt = DateTime.formatIso(DateTime.makeUnsafe(wait.retryAtMs));
            const message = `The model's rate limit was hit, and Droid was waiting until ${resetAt} to try again. T3 will continue the turn then.`;
            yield* logWarning(
              `${message} Droid scheduled a ${Math.round(wait.delayMs / 60_000)}-minute wait for session ${sessionId}.`,
            );
            const failure = makeProviderFailure({
              message,
              class: "usage_limit",
              code: "model_rate_limited",
              retryable: false,
              resetAt,
            });
            if (hasBackgroundWork(state)) {
              turn.cancelFailure = failure;
              return wait.retryAtMs;
            }
            stopRequested = true;
            stopReason = message;
            yield* settleTurn(state, turn, { kind: "failed", failure, disposition: "broken" });
            yield* rpc
              .request("droid.interrupt_session", {}, { timeout: WATCHDOG_INTERRUPT_TIMEOUT })
              .pipe(Effect.ignore);
            yield* Effect.uninterruptible(rpc.kill);
            return true;
          }),
        );
        if (typeof waitingUntilMs === "boolean") return waitingUntilMs;
        if (yield* cancelTurn(turn)) return true;
        yield* logWarning(
          "Droid did not confirm the cancel, so it is left to retry the turn itself.",
        );
        // Its silence is expected until the retry, so the quiet window starts there.
        turn.lastActivityMs = Math.max(turn.lastActivityMs, waitingUntilMs);
        return false;
      });

      /**
       * One timer per turn, set for the moment the turn would have been silent for the whole
       * limit, or for the rate-limit check before it. Droid's events and t3's answers only move
       * those moments, so the timer re-arms to the new one when it wakes early and each check runs
       * at most once per quiet window.
       */
      const watchTurn = Effect.fnUntraced(function* (
        state: DroidThreadState,
        turn: ActiveDroidTurn,
      ) {
        while (state.activeTurn === turn) {
          // Taken before the clock is read, so activity after this point wakes the wait below.
          const activity = turn.activity;
          const now = yield* Clock.currentTimeMillis;
          const quiet = awaitsQuietWork(state, turn);
          const quietSince = turn.lastActivityMs;
          const checkWait =
            quiet || turn.compaction !== undefined || turn.rateLimitCheckedAt === quietSince
              ? Number.POSITIVE_INFINITY
              : quietSince + RATE_LIMIT_CHECK_AFTER_MILLIS - now;
          const limitWait = quiet
            ? INACTIVITY_LIMIT_MILLIS
            : quietSince + INACTIVITY_LIMIT_MILLIS - now;
          if (checkWait <= 0 && limitWait > 0) {
            turn.rateLimitCheckedAt = quietSince;
            if (yield* expireRateLimitedTurn(state, turn, quietSince)) return;
            continue;
          }
          const wait = Math.min(checkWait, limitWait);
          if (wait > 0) {
            const woke = yield* Effect.raceFirst(
              Deferred.await(turn.finished).pipe(Effect.as("finished" as const)),
              Deferred.await(activity).pipe(Effect.as("activity" as const)),
            ).pipe(Effect.timeoutOption(wait));
            if (Option.isSome(woke) && woke.value === "finished") return;
          } else if (
            // A wait scheduled after the early check still ends the turn as a usage limit.
            (turn.compaction === undefined &&
              (yield* expireRateLimitedTurn(state, turn, quietSince))) ||
            (yield* expireTurn(state, turn))
          ) {
            return;
          }
        }
      });
      /**
       * A turn runs private when its thread already does, when it continues a fork of a private
       * thread, or when its model is private. A continuation sends nothing new, so no model counts.
       */
      const turnRunsPrivate = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterTurnInput,
        continuation: boolean,
      ) {
        if (threadPrivate || turnInput.providerThread.isPrivate === true) return true;
        const { lineage } = turnInput.appThread;
        if (
          lineage.relationshipToParent === "fork" &&
          lineage.parentThreadId !== null &&
          (yield* readPrivateThread(lineage.parentThreadId))
        ) {
          return true;
        }
        return !continuation && (yield* modelIsPrivate(turnInput.modelSelection));
      });

      /** Settles which process a turn runs in before the turn sends anything. */
      const prepareTurnProcess = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterTurnInput,
      ) {
        // The turn the orchestrator starts for what Droid began on its own sends nothing: Droid
        // is already running it, or has run it, and the user said nothing.
        const continuation =
          turnInput.message.createdBy === "agent" &&
          turnInput.message.creationSource === "provider";
        const privateRun = yield* turnRunsPrivate(turnInput, continuation);
        yield* refreshProcess(turnInput, privateRun, continuation);
        if (privateRun) yield* markThreadPrivate(turnInput.threadId);
        return { continuation, privateRun };
      });

      const startTurn = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterTurnInput,
      ) {
        const { continuation, privateRun } = yield* prepareTurnProcess(turnInput);
        const state = threadState;
        if (state === null) return yield* protocolError("Droid session has no registered thread");
        if (ended) return yield* protocolError("The Droid process has exited");
        if (state.activeTurn !== null) {
          return yield* protocolError(
            `Droid provider thread ${turnInput.providerThread.id} already has an active turn`,
          );
        }
        if (
          state.providerThread.nativeThreadRef?.nativeId !==
          turnInput.providerThread.nativeThreadRef?.nativeId
        ) {
          return yield* protocolError("Droid turn requested for a different native session");
        }

        if (privateRun && !continuation && !process.privateRun) {
          return yield* protocolError(
            "Droid is not running with telemetry and cloud sync off for this private thread",
          );
        }
        if (threadPrivate && state.providerThread.isPrivate !== true) {
          yield* updateProviderThread(state, { isPrivate: true });
        }

        // One frame covers runtime mode, interaction mode, model, and effort, and goes out only
        // when it would change something Droid is known to hold. The runtime mode stays the source
        // of truth for autonomy: a raise the thread took arrives here as the turn's mode, and any
        // other level Droid raised on its own is sent back.
        const asking = continuation
          ? undefined
          : desiredSettings(turnInput.runtimePolicy, turnInput.modelSelection);
        if (asking !== undefined && asking.modelId !== coreHold?.requestedModelId) {
          coreHold = undefined;
        }
        const desired = asking === undefined ? undefined : withCoreHold(asking);
        if (desired !== undefined && (settingsOwed || !droidHoldsSettings(known, desired))) {
          yield* sendSettings(desired);
        }

        const payload = continuation
          ? undefined
          : yield* resolvePromptPayload(turnInput.message.text, turnInput.message.attachments);
        const hasT3Mcp = (yield* mcpSessions.read(turnInput.threadId)) !== undefined;
        const feedbackLine =
          AGENT_FEEDBACK_INSTRUCTIONS[hasT3Mcp ? (turnInput.agentFeedback ?? "off") : "off"];
        const messageId = String(turnInput.message.messageId);

        yield* Effect.gen(function* () {
          if (
            threadState !== state ||
            state.activeTurn !== null ||
            ended ||
            closing ||
            state.providerThread.nativeThreadRef?.nativeId !==
              turnInput.providerThread.nativeThreadRef?.nativeId
          ) {
            return yield* protocolError("Droid turn ownership changed before it could start");
          }
          const wake = pendingWake?.state === state ? pendingWake : null;
          if (wake !== null && state.providerThread.appThreadId !== turnInput.threadId) {
            return yield* protocolError("Droid wake belongs to a different app thread");
          }
          // A user's message that arrives while Droid still runs the wake queues behind it, the way
          // a steer does, so the turn waits for the wake and then for the message.
          const behindWake = payload !== undefined && wake !== null && !wake.finished;
          // The native turn that ends this one, and the id its provider turn goes by.
          const nativeTurnId =
            wake !== null && (continuation || behindWake) ? wake.nativeTurnId : messageId;
          const providerNativeId = continuation
            ? (wake?.nativeTurnId ?? `continuation:${messageId}`)
            : messageId;
          const startedAt = yield* DateTime.now;
          const startedAtMs = yield* Clock.currentTimeMillis;
          state.providerThread = privateMark({
            ...turnInput.providerThread,
            pendingBackgroundTasks: rosterOf(state),
          });
          const providerTurn: OrchestrationV2ProviderTurn = {
            id: idAllocator.derive.providerTurn({
              driver: DROID_PROVIDER,
              nativeTurnId: providerNativeId,
            }),
            providerThreadId: turnInput.providerThread.id,
            nodeId: turnInput.rootNodeId,
            runAttemptId: turnInput.attemptId,
            nativeTurnRef: continuation && wake === null ? null : droidRef(providerNativeId),
            ordinal: turnInput.providerTurnOrdinal,
            status: "running",
            startedAt,
            completedAt: null,
          };
          const turn: ActiveDroidTurn = {
            turnInput,
            providerTurn,
            mapper: createDroidTurnState({
              firstItemOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
              sessionUsage,
              contextUsage: state.providerThread.contextUsage ?? undefined,
              requestedModel:
                asking === undefined || desired === undefined
                  ? undefined
                  : {
                      modelId: asking.modelId,
                      router: asking.router,
                      selection: turnInput.modelSelection,
                      ...(desired.modelId === asking.modelId ? {} : { held: desired.modelId }),
                    },
            }),
            errorMessage: undefined,
            usageLimit: undefined,
            nativeTurnId,
            unstarted: undefined,
            nativeSettled: false,
            lastActivityMs: startedAtMs,
            startedAtMs,
            rateLimitCheckedAt: undefined,
            cancelFailure: undefined,
            finished: yield* Deferred.make<void>(),
            activity: yield* Deferred.make<void>(),
            queuedSteers: new Map(),
            awaitingNative: new Set(),
            compaction: undefined,
            approvedForSession: false,
          };
          // Installed before the request so nothing Droid sends right after the ack is lost.
          state.activeTurn = turn;
          let unstarted: ActiveDroidTurn["unstarted"];
          if (payload !== undefined) {
            const sendsFeedbackLine = feedbackLine !== "" && state.feedbackLine !== feedbackLine;
            const text = sendsFeedbackLine
              ? `${payload.text}\n\n<system-reminder>${feedbackLine}</system-reminder>`
              : payload.text;
            if (behindWake) turn.queuedSteers.set(messageId, text);
            else unstarted = { messageId, text };
            yield* request("droid.add_user_message", {
              text,
              messageId,
              ...(behindWake ? { queuePlacement: "end_of_turn" } : {}),
              ...(payload.images.length === 0 ? {} : { images: payload.images }),
            }).pipe(
              Effect.onError(() =>
                Effect.sync(() => {
                  if (state.activeTurn === turn) state.activeTurn = null;
                }),
              ),
            );
            // Droid may still discard a queued message, so the next turn sends the line again.
            if (sendsFeedbackLine && !behindWake) state.feedbackLine = feedbackLine;
          }
          yield* emit({
            type: "provider_turn.updated",
            driver: DROID_PROVIDER,
            threadId: turnInput.threadId,
            providerTurn,
          });
          yield* updateProviderThread(state, {
            status: "active",
            firstRunOrdinal: state.providerThread.firstRunOrdinal ?? turnInput.runOrdinal,
            lastRunOrdinal: turnInput.runOrdinal,
          });
          yield* updateProviderSession("running", null, desired?.modelId);
          if (wake !== null) {
            yield* replayWake(wake);
          } else if (continuation) {
            // The wake this continuation was for is gone, and with it the work it stood for.
            yield* settleTurn(state, turn, { kind: "completed", disposition: "reusable" });
          }
          // Set after the replay: a wake that already finished is not ahead of the message.
          turn.unstarted = unstarted;
          if (state.activeTurn === turn) yield* watchTurn(state, turn).pipe(Effect.forkIn(scope));
        }).pipe(permit.withPermits(1));
      });

      /**
       * Droid does not stop a compaction. It answers `interrupt_session` at once, goes on
       * compacting, and queues the next message behind it. Killing the process is the only stop,
       * and the stored session is still the one from before the compaction, so the next turn
       * loads it on a new process.
       */
      const stopCompaction = Effect.fnUntraced(function* (
        state: DroidThreadState,
        turn: ActiveDroidTurn,
      ) {
        const killed = yield* permit.withPermits(1)(
          Effect.gen(function* () {
            if (state.activeTurn !== turn) return false;
            stopRequested = true;
            // Nothing more is sent to a process on its way out.
            ended = true;
            // The kill is a process exit: a wake held for the process goes with it.
            pendingWake = null;
            yield* finishTurn(state, turn, { kind: "interrupted", disposition: "reusable" });
            // Still under the permit, so the end of the event stream is handled after the turn
            // settled and cannot report it as a process exit.
            yield* Effect.uninterruptible(rpc.kill);
            return true;
          }),
        );
        // The next turn opens a new session once this one has published that it stopped.
        if (killed) yield* Deferred.await(eventsEnded);
      });

      const interruptTurn = Effect.fnUntraced(function* (
        interruptInput: ProviderAdapter.ProviderAdapterInterruptInput,
      ) {
        const state = threadState;
        const turn = state?.activeTurn ?? null;
        // Every user Stop asks for a runtime restart, and may arrive after the turn it names has
        // settled. If Droid is meanwhile running a wake nobody owns, the Stop is meant for that
        // too: the process dies with it, as Pi's does, and so do the background tasks that
        // outlive their turns. Otherwise it has nothing left to stop.
        if (turn === null && interruptInput.requestRuntimeRestart === true) {
          return yield* stopUnownedWork();
        }
        if (
          state === null ||
          turn === null ||
          turn.providerTurn.id !== interruptInput.providerTurnId
        ) {
          return yield* protocolError(`Droid turn ${interruptInput.providerTurnId} is not active`);
        }
        if (turn.compaction !== undefined) return yield* stopCompaction(state, turn);
        // Under the event permit so a notification being mapped cannot overwrite the flag with
        // the state it read before it.
        const markInterruptRequested = (interruptRequested: boolean) =>
          permit.withPermits(1)(
            Effect.sync(() => {
              turn.mapper = { ...turn.mapper, interruptRequested };
            }),
          );
        // Set before the request: Droid's cancel answers can arrive before the reply does.
        yield* markInterruptRequested(true);
        yield* request("droid.interrupt_session", {}).pipe(
          Effect.tapError(() => markInterruptRequested(false)),
        );
        // A Stop stops the background tasks too, and only the death of the process running them
        // does that. The turn is settled under the same permit first, so the exit the kill brings
        // cannot report it as a crash; a turn Droid ended itself leaves the retiring to the
        // process end.
        const stopped = yield* permit.withPermits(1)(
          Effect.gen(function* () {
            if (state.activeTurn === turn) {
              // A stopped turn takes no answers, and Droid hears one for each request it sent.
              yield* cancelOpenRequests(true);
              // With no native turn running, only a queued steer holds the t3 turn open, and
              // Droid sends no completion for a turn it never started.
              if (turn.nativeSettled && turn.awaitingNative.size === 0) {
                yield* finishTurn(state, turn, { kind: "interrupted", disposition: "reusable" });
                yield* updateProviderSession("ready", null);
              }
            }
            // A turn that took over in the meantime is not this Stop's to stop.
            return interruptInput.requestRuntimeRestart === true &&
              (state.activeTurn === turn || state.activeTurn === null)
              ? yield* stopBackgroundTasks(state)
              : false;
          }),
        );
        // The next turn opens a new session once this one has published that it stopped.
        if (stopped) yield* Deferred.await(eventsEnded);
      });

      const steerTurn = Effect.fnUntraced(function* (
        steerInput: ProviderAdapter.ProviderAdapterSteerInput,
      ) {
        const notActive = () =>
          protocolError(`Droid turn ${steerInput.providerTurnId} is not active`);
        const target = threadState?.activeTurn ?? null;
        if (target === null || target.providerTurn.id !== steerInput.providerTurnId) {
          return yield* notActive();
        }
        const message = steerInput.message;
        const payload = yield* resolvePromptPayload(message.text, message.attachments);
        const messageId = String(message.messageId);

        // A turn finishes under this permit, so once the turn is seen active here a late steer
        // cannot slip in behind its terminal: it fails before anything is sent, as in Pi.
        yield* Effect.gen(function* () {
          const state = threadState;
          if (state === null || state.activeTurn !== target || ended || closing) {
            return yield* notActive();
          }
          if (target.compaction !== undefined) {
            return yield* protocolError("Droid takes no message while it compacts the session");
          }
          // No turn item here: the orchestrator already records the steer's user_message under
          // this message id, and an adapter item with the same id would overwrite its intent
          // and context.
          target.queuedSteers.set(messageId, payload.text);
          yield* request("droid.add_user_message", {
            text: payload.text,
            messageId,
            queuePlacement: "end_of_turn",
            ...(payload.images.length === 0 ? {} : { images: payload.images }),
          }).pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                target.queuedSteers.delete(messageId);
              }),
            ),
          );
        }).pipe(permit.withPermits(1));
      });

      const respondToRuntimeRequest = Effect.fnUntraced(function* (
        requestInput: ProviderAdapter.ProviderAdapterRuntimeRequestResponseInput,
      ) {
        const key = String(requestInput.requestId);
        const pending = pendingRequests.get(key);
        if (pending === undefined) {
          return yield* protocolError(`Droid has no open request ${requestInput.requestId}`);
        }
        const { kind } = pending;
        const decision = requestInput.decision;
        let reply: unknown;
        let status: "resolved" | "cancelled" = "resolved";
        let outcome: Pick<OrchestrationV2RuntimeRequest, "decision" | "answers"> = {};
        if (kind.type === "permission") {
          if (decision === undefined) return yield* protocolError("An approval needs a decision");
          reply = droidPermissionReply(kind.request, decision);
          if (reply === undefined) {
            return yield* protocolError(`Droid offered no option for ${decision} in this request`);
          }
          status = decision === "cancel" ? "cancelled" : "resolved";
          outcome = { decision };
          // Set before the reply: Droid reports the raised autonomy as soon as it has the answer.
          if (decision === "acceptForSession") pending.turn.approvedForSession = true;
        } else {
          const answered =
            decision === "cancel" || decision === "decline"
              ? undefined
              : droidAskUserReply(kind.request, requestInput.answers);
          reply = answered ?? DROID_ASK_USER_CANCELLED;
          if (answered === undefined) {
            status = "cancelled";
            outcome = { decision: "cancel" };
          } else if (requestInput.answers !== undefined) {
            outcome = { answers: requestInput.answers };
          }
        }
        yield* rpc.respond(pending.inboundId, reply);
        pendingRequests.delete(key);
        // Droid has been waiting on t3 and now has the answer: its silence counts from here.
        yield* noteActivity(pending.turn);
        if (kind.type === "permission" && (decision === "decline" || decision === "cancel")) {
          // Droid reports the declined tool as an error result; that is a refusal, not a failure.
          pending.turn.mapper = {
            ...pending.turn.mapper,
            declinedToolUseIds: new Set([
              ...pending.turn.mapper.declinedToolUseIds,
              ...kind.request.toolUseIds,
            ]),
          };
        }
        yield* settleRequest(pending, status, outcome);
      });

      const threadSnapshot = (
        state: DroidThreadState,
      ): ProviderAdapter.ProviderAdapterThreadSnapshot => {
        const threadId = state.providerThread.appThreadId ?? input.threadId;
        const nativeId = state.providerThread.nativeThreadRef?.nativeId ?? "";
        const messages = state.history.map((message, index): OrchestrationV2ConversationMessage => {
          const at = Option.getOrElse(
            DateTime.make(message.createdAt ?? Number.NaN),
            () => state.providerThread.createdAt,
          );
          return {
            id: idAllocator.derive.messageFromProviderItem({
              driver: DROID_PROVIDER,
              nativeItemId: `${nativeId}:snapshot-message:${index}`,
            }),
            threadId,
            runId: null,
            nodeId: null,
            role: message.role,
            text: message.text,
            attachments: [],
            streaming: false,
            createdBy: message.role === "user" ? "user" : "agent",
            creationSource: "provider",
            createdAt: at,
            updatedAt: at,
          };
        });
        return {
          providerThread: state.providerThread,
          messages,
          runtimeRequests: [],
        };
      };

      const readThreadSnapshot = Effect.fnUntraced(function* (
        snapshotInput: ProviderAdapter.ProviderAdapterReadThreadSnapshotInput,
      ) {
        const state = threadState;
        const wantedNativeId = snapshotInput.providerThread.nativeThreadRef?.nativeId;
        if (state === null || wantedNativeId == null || boundNativeId() !== wantedNativeId) {
          return yield* protocolError(
            "Droid snapshot requested for a thread this session does not host",
          );
        }
        return threadSnapshot(state);
      });

      const newSessionIdOf = (method: string, result: unknown) => {
        const newSessionId = field(result, "newSessionId");
        return Predicate.isString(newSessionId) && newSessionId.length > 0
          ? Effect.succeed(newSessionId)
          : Effect.fail(protocolError(`${method} returned no newSessionId`));
      };

      /**
       * True while Droid holds a turn it started on its own that no t3 turn owns yet. Rewinding or
       * forking under it would let that turn land on the wrong history, so both refuse.
       */
      const wakePending = () => pendingWake !== null;

      /**
       * The rewind forks a session ending just before the turn after the target but leaves the
       * process on the old one, so the new one is loaded before it takes any frame. The session id
       * only moves forward: the old session keeps its history on Droid's side, and nothing here or
       * in `handleEvent` looks at it again.
       */
      const rollbackThread = Effect.fnUntraced(function* (
        rollbackInput: ProviderAdapter.ProviderAdapterRollbackThreadInput,
      ) {
        const row = rollbackInput.providerThread;
        const sourceId = row.nativeThreadRef?.nativeId;
        if (sourceId === undefined || sourceId === null) {
          return yield* protocolError("The provider thread has no Droid session to roll back");
        }
        const providerThreadTurns = rollbackInput.providerThreadTurns.filter(
          (turn) => turn.providerThreadId === row.id,
        );
        const laterTurn = droidRollbackMessageId({
          target: rollbackInput.target,
          providerThreadTurns,
        });
        if (laterTurn === undefined) {
          return yield* protocolError(
            "The Droid turn after the rollback target has no strong message id to rewind to",
          );
        }
        const appThreadId = row.appThreadId ?? input.threadId;

        // Under the event permit, like the start of a turn: no notification is mapped between
        // the checks below and the swap of the session.
        return yield* Effect.gen(function* () {
          if (ended || closing) return yield* protocolError("The Droid process has exited");
          const state = threadState;
          if (state?.activeTurn != null) {
            return yield* protocolError("Cannot roll back a Droid session while a turn is active");
          }
          if (wakePending()) {
            return yield* protocolError("Cannot roll back a Droid session while a wake is pending");
          }
          if (state !== null && boundNativeId() !== sourceId) {
            return yield* protocolError(
              "Droid rollback requested for a thread this session does not host",
            );
          }
          if (laterTurn === null) {
            // No later turn reached Droid, so there is nothing to discard.
            const hosted = state ?? (yield* adoptSession(sourceId, row, appThreadId));
            return threadSnapshot(hosted);
          }
          const storedIdsOf = (loaded: unknown) =>
            droidMessageIds(field(field(loaded, "session"), "messages"));
          const pick = (storedMessageIds: ReadonlySet<string> | undefined) =>
            droidRollbackMessageId({
              target: rollbackInput.target,
              providerThreadTurns,
              ...(storedMessageIds === undefined ? {} : { storedMessageIds }),
            });
          // Droid rewinds only from a loaded session, and a fresh process (after a restart) has
          // none; that load also lists the messages Droid stored.
          let hosted = state;
          let stored: ReadonlySet<string> | undefined;
          if (hosted === null) {
            const adopted = yield* adoptSessionLoaded(sourceId, row, appThreadId);
            hosted = adopted.state;
            stored = storedIdsOf(adopted.result);
          }
          const firstId = pick(stored);
          if (firstId === undefined) {
            return yield* protocolError(
              "The Droid turn after the rollback target has no strong message id to rewind to",
            );
          }
          if (firstId === null) return threadSnapshot(hosted);

          const rewind = (messageId: string) =>
            request("droid.execute_rewind", {
              sessionId: sourceId,
              messageId,
              filesToRestore: [],
              filesToDelete: [],
              forkTitle: DROID_REWIND_TITLE,
            }).pipe(Effect.flatMap((result) => newSessionIdOf("execute_rewind", result)));
          // Droid refuses to rewind to a message it never stored, such as a send it rejected. Only
          // then is its stored history read, to cut at the first later turn it holds, or nowhere.
          const rewindPastUnstored = rewind(firstId).pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                const known =
                  stored ??
                  storedIdsOf(
                    yield* loadSession(sourceId, appThreadId).pipe(
                      Effect.tap((result) => Effect.sync(() => noteLoadedSession(result))),
                    ),
                  );
                const storedId = pick(known);
                if (storedId === undefined || storedId === firstId) return yield* error;
                return storedId === null ? null : yield* rewind(storedId);
              }),
            ),
          );
          // The cut falls before the first user message, which Droid may refuse to rewind to. The
          // thread then moves to an empty session, the same state with nothing before it.
          const rewoundId =
            rollbackInput.target.type === "thread_start"
              ? yield* rewindPastUnstored.pipe(
                  Effect.catch((error) =>
                    logWarning(
                      `Droid could not rewind session ${sourceId} to its start (${describeFailure(error)}); starting a fresh session.`,
                    ).pipe(Effect.as(undefined)),
                  ),
                )
              : yield* rewindPastUnstored;
          if (rewoundId === null) return threadSnapshot(hosted);
          const settingsNow = () => desiredSettings(asked.runtimePolicy, asked.modelSelection);
          if (rewoundId === undefined) {
            return threadSnapshot(
              yield* startSession(settingsNow(), row, appThreadId, asked.runtimePolicy.memory),
            );
          }

          const rewound = yield* adoptSession(rewoundId, row, appThreadId);
          // The load took no settings, so they go out now, computed against the rewound session's
          // model list. A failed frame leaves nothing known and the next turn sends them again.
          yield* sendSettings(settingsNow()).pipe(
            Effect.catch((error) =>
              logWarning(
                `Droid did not take the settings of the rewound session: ${describeFailure(error)}`,
              ),
            ),
          );
          return threadSnapshot(rewound);
        }).pipe(permit.withPermits(1));
      });

      /**
       * Moves the thread to the session Droid compacted into. The state is updated in place so the
       * turn that asked for the compaction stays attached to it.
       */
      const switchSession = Effect.fnUntraced(function* (
        state: DroidThreadState,
        turn: ActiveDroidTurn,
        nativeId: string,
      ) {
        const result = yield* loadSession(nativeId, state.providerThread.appThreadId);
        noteLoadedSession(result);
        state.identity = loadedIdentity(result);
        state.history = visibleDroidHistory(field(field(result, "session"), "messages"));
        // The counts belong to the retired session.
        turn.mapper = { ...turn.mapper, sessionUsage: undefined, turnBaseline: undefined };
        yield* updateProviderThread(state, { nativeThreadRef: droidRef(nativeId) });
      });

      /**
       * Waits for Droid's answer to `compact_session`, then settles the compaction turn. A stop (a
       * kill) or an exit that came first has settled it already, and the request's failure then
       * changes nothing.
       */
      const settleCompaction = Effect.fnUntraced(function* (
        state: DroidThreadState,
        turn: ActiveDroidTurn,
      ) {
        const exit = yield* Effect.exit(request("droid.compact_session", {}));
        if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return;
        yield* Effect.gen(function* () {
          if (state.activeTurn !== turn) return;
          if (Exit.isFailure(exit)) {
            const error = Cause.squash(exit.cause);
            if (isRpcTerminated(error)) {
              return yield* settleTurn(
                state,
                turn,
                processExitOutcome(closing, "Droid exited during the compaction."),
              );
            }
            return yield* settleTurn(state, turn, {
              kind: "failed",
              failure: makeProviderFailure({
                message: `Droid context compaction failed: ${redactor
                  .text(describeFailure(error))
                  .slice(0, MAX_ERROR_MESSAGE_CHARS)}`,
                class: "provider_error",
                code: "compaction_failed",
                retryable: false,
              }),
              disposition: "reusable",
            });
          }
          // Droid keeps the session id unless it moves the conversation to a new session.
          const newSessionId = field(exit.value, "newSessionId");
          if (
            Predicate.isString(newSessionId) &&
            newSessionId.length > 0 &&
            newSessionId !== boundNativeId()
          ) {
            const switched = yield* Effect.exit(switchSession(state, turn, newSessionId));
            if (Exit.isFailure(switched)) {
              const detail = describeFailure(Cause.squash(switched.cause));
              yield* logWarning(
                `Droid compacted into session ${newSessionId} but it could not be loaded: ${detail}`,
              );
              // The process may serve either session, so nothing more is sent to it.
              return yield* settleTurn(state, turn, {
                kind: "failed",
                failure: makeProviderFailure({
                  message: "Droid compacted the session but the new session could not be loaded.",
                  class: "provider_error",
                  code: "compaction_session_lost",
                  retryable: false,
                }),
                disposition: "broken",
              });
            }
          }
          state.feedbackLine = undefined;
          yield* settleTurn(state, turn, { kind: "completed", disposition: "reusable" });
        }).pipe(permit.withPermits(1));
      });

      /**
       * Starts a compaction turn. `compact_session` takes no user message, so the provider turn has
       * no native turn and no message id to rewind to. The turn is open when this returns; the
       * request runs beside it and settles it, like the events of any other turn.
       */
      const compactThread = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterTurnInput,
      ) {
        const { continuation, privateRun } = yield* prepareTurnProcess(turnInput);
        const state = threadState;
        if (state === null) return yield* protocolError("Droid session has no registered thread");
        if (ended) return yield* protocolError("The Droid process has exited");
        if (state.activeTurn !== null) {
          return yield* protocolError(
            `Droid provider thread ${turnInput.providerThread.id} already has an active turn`,
          );
        }
        if (privateRun && !continuation && !process.privateRun) {
          return yield* protocolError(
            "Droid is not running with telemetry and cloud sync off for this private thread",
          );
        }
        if (threadPrivate && state.providerThread.isPrivate !== true) {
          yield* updateProviderThread(state, { isPrivate: true });
        }
        const sameSession = () =>
          state.providerThread.nativeThreadRef?.nativeId ===
          turnInput.providerThread.nativeThreadRef?.nativeId;
        if (!sameSession()) {
          return yield* protocolError("Droid compaction requested for a different native session");
        }

        const turn = yield* Effect.gen(function* () {
          if (
            threadState !== state ||
            state.activeTurn !== null ||
            ended ||
            closing ||
            !sameSession()
          ) {
            return yield* protocolError("Droid turn ownership changed before it could start");
          }
          const startedAt = yield* DateTime.now;
          const startedAtMs = yield* Clock.currentTimeMillis;
          state.providerThread = privateMark({
            ...turnInput.providerThread,
            pendingBackgroundTasks: rosterOf(state),
          });
          const providerTurn: OrchestrationV2ProviderTurn = {
            id: idAllocator.derive.providerTurn({
              driver: DROID_PROVIDER,
              nativeTurnId: `compaction:${String(turnInput.message.messageId)}`,
            }),
            providerThreadId: turnInput.providerThread.id,
            nodeId: turnInput.rootNodeId,
            runAttemptId: turnInput.attemptId,
            nativeTurnRef: null,
            ordinal: turnInput.providerTurnOrdinal,
            status: "running",
            startedAt,
            completedAt: null,
          };
          const opened = createDroidTurnState({
            firstItemOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
            sessionUsage,
            contextUsage: state.providerThread.contextUsage ?? undefined,
          });
          const compaction = { ordinal: opened.nextItemOrdinal, startedAt };
          const compacting: ActiveDroidTurn = {
            turnInput,
            providerTurn,
            mapper: { ...opened, nextItemOrdinal: compaction.ordinal + 1 },
            errorMessage: undefined,
            usageLimit: undefined,
            // No native turn runs, so none owes a completion.
            nativeTurnId: undefined,
            unstarted: undefined,
            nativeSettled: true,
            lastActivityMs: startedAtMs,
            startedAtMs,
            rateLimitCheckedAt: undefined,
            cancelFailure: undefined,
            finished: yield* Deferred.make<void>(),
            activity: yield* Deferred.make<void>(),
            queuedSteers: new Map(),
            awaitingNative: new Set(),
            compaction,
            approvedForSession: false,
          };
          state.activeTurn = compacting;
          yield* emit({
            type: "provider_turn.updated",
            driver: DROID_PROVIDER,
            threadId: turnInput.threadId,
            providerTurn,
          });
          yield* updateProviderThread(state, {
            status: "active",
            firstRunOrdinal: state.providerThread.firstRunOrdinal ?? turnInput.runOrdinal,
            lastRunOrdinal: turnInput.runOrdinal,
          });
          yield* updateProviderSession("running", null);
          yield* emitMapped(
            state,
            droidCompactionEvents(
              eventContext(state, compacting),
              { ...compaction, status: "running" },
              startedAt,
            ),
          );
          // A wake that was waiting for a turn lands in this one, as it does in Pi's.
          if (pendingWake?.state === state) yield* replayWake(pendingWake);
          return compacting;
        }).pipe(permit.withPermits(1));

        yield* watchTurn(state, turn).pipe(Effect.forkIn(scope));
        yield* settleCompaction(state, turn).pipe(Effect.forkIn(scope));
      });

      /**
       * A fork that fails after the source was loaded leaves the process on the source. The thread
       * the runtime already hosts gets its session back; if that fails too, nothing is hosted, so
       * no turn can go to the wrong session.
       */
      const returnToHosted = Effect.fnUntraced(function* (hosted: DroidThreadState | null) {
        const hostedId = hosted?.providerThread.nativeThreadRef?.nativeId;
        if (hosted === null || hostedId === undefined || hostedId === null) return;
        known = {};
        yield* loadSession(hostedId, hosted.providerThread.appThreadId).pipe(
          Effect.map(noteLoadedSession),
          Effect.catch((error) =>
            Effect.sync(() => {
              if (threadState === hosted) threadState = null;
            }).pipe(
              Effect.andThen(
                logWarning(
                  `Droid could not return to session ${hostedId} after a failed fork: ${describeFailure(error)}`,
                ),
              ),
            ),
          ),
        );
      });

      /**
       * `fork_session` forks whichever session the process holds and leaves the process there, so
       * the source is loaded first; a fork from an earlier turn then rewinds the copy, and the
       * source is never touched. A runtime serves one thread, so the fork's replaces the one it
       * hosted before.
       */
      const forkThread = Effect.fnUntraced(function* (
        forkInput: ProviderAdapter.ProviderAdapterForkThreadInput,
      ) {
        const source = forkInput.sourceProviderThread;
        const sourceId = source.nativeThreadRef?.nativeId;
        if (sourceId === undefined || sourceId === null) {
          return yield* protocolError("The source provider thread has no Droid session to fork");
        }
        // The turns come unfiltered: those of other provider threads of the same app thread are in
        // them, and so are turns of runs a rollback removed.
        const sourceTurns = (forkInput.sourceProviderTurns ?? []).filter(
          (turn) => turn.providerThreadId === source.id,
        );
        const target =
          forkInput.providerTurnId === undefined
            ? undefined
            : sourceTurns.find((turn) => turn.id === forkInput.providerTurnId);
        if (forkInput.providerTurnId !== undefined && target === undefined) {
          return yield* protocolError("The fork target is not a turn of the source thread");
        }

        return yield* Effect.gen(function* () {
          if (ended || closing) return yield* protocolError("The Droid process has exited");
          const hosted = threadState;
          if (hosted?.activeTurn != null) {
            return yield* protocolError("Cannot fork a Droid session while a turn is active");
          }
          if (wakePending()) {
            return yield* protocolError("Cannot fork a Droid session while a wake is pending");
          }
          // A fork carries the source's conversation, so it is private when the source is.
          if (
            source.isPrivate === true ||
            (source.appThreadId !== null && (yield* readPrivateThread(source.appThreadId)))
          ) {
            yield* markThreadPrivate(forkInput.targetThreadId);
          }
          if (threadPrivate) yield* matchProcessPrivacy(true);
          // The process goes on serving the fork, so even the source loads with the target's tools.
          const load = (sessionId: string) => loadSession(sessionId, forkInput.targetThreadId);
          const sourceLoaded = yield* load(sourceId).pipe(
            Effect.tapError((error) =>
              logWarning(`Droid could not load session ${sourceId}: ${describeFailure(error)}`),
            ),
          );
          // From here the process serves the source, whichever way this ends.
          const forked = yield* Effect.gen(function* () {
            const forkedId = yield* request("droid.fork_session", { title: DROID_FORK_TITLE }).pipe(
              Effect.flatMap((result) => newSessionIdOf("fork_session", result)),
            );
            const rewindTo = droidForkRewindMessageId({
              targetOrdinal: target?.ordinal,
              providerThreadTurns: sourceTurns,
              sourceMessageIds: droidMessageIds(field(field(sourceLoaded, "session"), "messages")),
            });
            const finalId =
              rewindTo === null
                ? forkedId
                : yield* request("droid.execute_rewind", {
                    sessionId: forkedId,
                    messageId: rewindTo,
                    filesToRestore: [],
                    filesToDelete: [],
                    forkTitle: DROID_FORK_TITLE,
                  }).pipe(Effect.flatMap((result) => newSessionIdOf("execute_rewind", result)));
            return { finalId, loaded: yield* load(finalId) };
          }).pipe(Effect.onError(() => returnToHosted(hosted)));

          const providerThread: OrchestrationV2ProviderThread = privateMark({
            ...bindThread(forked.finalId, undefined, forkInput.targetThreadId, yield* DateTime.now),
            ownerNodeId: forkInput.ownerNodeId ?? null,
            forkedFrom: {
              providerThreadId: source.id,
              ...(forkInput.providerTurnId === undefined
                ? {}
                : { providerTurnId: forkInput.providerTurnId }),
            },
          });
          noteLoadedSession(forked.loaded);
          sessionUsage = undefined;
          if (hosted !== null) yield* retireBackground(hosted, "interrupted");
          threadState = {
            providerThread,
            identity: loadedIdentity(forked.loaded),
            activeTurn: null,
            history: visibleDroidHistory(field(field(forked.loaded, "session"), "messages")),
            latestPlan: undefined,
            latestTodoList: undefined,
            subagents: new Map(),
            backgroundCommands: new Map(),
          };
          return providerThread;
        }).pipe(permit.withPermits(1));
      });

      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        instanceId: options.instanceId,
        driver: DROID_PROVIDER,
        providerSessionId: input.providerSessionId,
        get providerSession() {
          return sessionEntity;
        },
        events: Stream.fromQueue(events),
        backgroundTasksEndWithProcess: true,
        getModelContextWindow: (selection) =>
          selection.instanceId === options.instanceId
            ? contextLimits.get(resolveDroidModelId(selection.model))?.window
            : undefined,
        handoffsIgnoreAutoCompact: true,
        // A wake counts: Droid has work of its own under way for the thread that no turn owns yet.
        hasPendingBackgroundWork: Effect.sync(
          () => pendingWake !== null || (threadState !== null && hasBackgroundWork(threadState)),
        ),
        hasPendingBackgroundWorkForThread: (providerThread) =>
          Effect.sync(
            () =>
              threadState !== null &&
              threadState.providerThread.id === providerThread.id &&
              (pendingWake !== null || hasBackgroundWork(threadState)),
          ),
        ensureThread: (threadInput) =>
          ensureThread(threadInput).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: DROID_PROVIDER,
                  threadId: threadInput.threadId,
                  cause,
                }),
            ),
          ),
        resumeThread: (threadInput) =>
          resumeThread(
            threadInput.providerThread,
            threadInput.providerThread.appThreadId ?? threadInput.threadId ?? input.threadId,
          ).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: DROID_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: threadInput.providerThread.id,
                  cause,
                }),
            ),
          ),
        startTurn: (turnInput) =>
          startTurn(turnInput).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: DROID_PROVIDER,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  cause,
                }),
            ),
          ),
        steerTurn: (steerInput) =>
          steerTurn(steerInput).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterSteerRunError({
                  driver: DROID_PROVIDER,
                  providerThreadId: steerInput.providerThread.id,
                  providerTurnId: steerInput.providerTurnId,
                  cause,
                }),
            ),
          ),
        interruptTurn: (interruptInput) =>
          interruptTurn(interruptInput).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterInterruptError({
                  driver: DROID_PROVIDER,
                  providerThreadId: interruptInput.providerThread.id,
                  providerTurnId: interruptInput.providerTurnId,
                  cause,
                }),
            ),
          ),
        setRuntimeMode: ({ providerThread, runtimeMode }) =>
          setRuntimeMode(providerThread, runtimeMode).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: DROID_PROVIDER,
                  detail: "Droid did not take the runtime mode change",
                  cause,
                }),
            ),
          ),
        respondToRuntimeRequest: (requestInput) =>
          respondToRuntimeRequest(requestInput).pipe(
            permit.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: DROID_PROVIDER,
                  requestId: requestInput.requestId,
                  cause,
                }),
            ),
          ),
        readThreadSnapshot: (snapshotInput) =>
          readThreadSnapshot(snapshotInput).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                  driver: DROID_PROVIDER,
                  providerThreadId: snapshotInput.providerThread.id,
                  cause,
                }),
            ),
          ),
        rollbackThread: (rollbackInput) =>
          rollbackThread(rollbackInput).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterRollbackThreadError({
                  driver: DROID_PROVIDER,
                  providerThreadId: rollbackInput.providerThread.id,
                  checkpointId: rollbackInput.target.checkpointId,
                  cause,
                }),
            ),
          ),
        compactThread: (turnInput) =>
          compactThread(turnInput).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: DROID_PROVIDER,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  cause,
                }),
            ),
          ),
        forkThread: (forkInput) =>
          forkThread(forkInput).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterForkThreadError({
                  driver: DROID_PROVIDER,
                  providerThreadId: forkInput.sourceProviderThread.id,
                  cause,
                }),
            ),
          ),
      };
      return runtime;
    }),
  });
});

export type DroidAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost;

export const DroidAdapterV2Driver: ProviderAdapterDriver<DroidSettings, DroidAdapterV2DriverEnv> = {
  create: Effect.fn("DroidAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<DroidSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      return yield* makeDroidAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: DROID_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create Droid adapter.",
              cause,
            }),
        ),
      ),
  ),
};
