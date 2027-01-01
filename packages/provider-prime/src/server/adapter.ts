import { LISTENER_OWNER_ENV, listenerOwner } from "@t3tools/provider-core/server/listenerOwner";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { markdownCodeRanges } from "@t3tools/shared/markdownLinks";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { readToolOutputImage } from "@t3tools/shared/toolOutput";
import * as Predicate from "effect/Predicate";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import {
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderGoal,
  type OrchestrationV2ProviderRef,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type OrchestrationV2ProviderTurnTokenUsage,
  TOOL_STOPPED_AWAITING_APPROVAL,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import { PrimeSettings } from "../settings.ts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  extractStreamedToolField,
  mcpToolPresentation,
  STREAMED_TOOL_JSON_SCAN_LIMIT,
} from "@t3tools/provider-core/server/mcpToolPresentation";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { primeSessionCommandName } from "./commands.ts";
import {
  isPrimeBusyRejection,
  primeAgentEndErrorMessage,
  primeAgentEndFailed,
  primeAutonomousContinuation,
  primeAutonomousNotice,
  primeCustomMessageHidden,
  primeCustomMessageNotice,
  primeContentText as contentText,
  primeDiscardedHistory,
  primeForkBoundary,
  primeForkMessages,
  primeErrorMessage,
  primeHeartbeatNotification,
  primeIpythonFileChange,
  primeIpythonUpdate,
  primeMessageLead,
  primeProviderGoal,
  primeRlmChildSignature,
  primeRlmChildView,
  primeSessionCommandFailure,
  primeSessionForkReader,
  primeToolItem,
  primeTurnFingerprint,
  primeUserEntryHash,
  PRIME_STRANDED_LEADS,
  type PrimeAutonomousContinuation,
  type PrimeForkMessage,
  type PrimeStrandedLead,
  type PrimeTurnLead,
} from "./events.ts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@t3tools/provider-core/server/failure";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { PrimeProviderCapabilities } from "./capabilities.ts";
import {
  classifyPrimeEvent,
  decodePrimeState,
  isPrimeStateIdle,
  findReportedPrimeModel,
  makePrimeRpcConnection,
  resolvePrimeModelSlug,
  requestUnsavedSelection,
  PrimeRpcError,
  type PrimeRpcTimeoutError,
  primeRecordField as recordField,
  primeRecordNumber as recordNumber,
  primeRecordString as recordString,
  type PrimeRpcConnection,
  type PrimeRpcRecord,
  type PrimeSessionActionSnapshot,
} from "./rpc.ts";
import {
  buildPrimeRpcLaunch,
  materializePrimeT3McpExtension,
  resolvePrimeLaunchArgs,
} from "./mcpInjection.ts";
import {
  PRIME_FILE_CHANGE_TOOLS,
  PRIME_RUNTIME_MODE_COMMAND,
  PRIME_T3_INLINE_CONTEXT_COMMAND,
  type PrimeRuntimeMode,
  primeRuntimeMode,
  T3_WORKSPACE_ENV_PREFIX,
} from "./mcpExtensionSource.ts";

export const PRIME_PROVIDER = ProviderDriverKind.make("prime-agent");
const PRIME_DRIVER_KIND = PRIME_PROVIDER;

/**
 * Sentinel model slug meaning "do not call set_model": Prime resolves the model
 * from the user's own settings.json (`defaultProvider`/`defaultModel`).
 */
const PRIME_INHERIT_MODEL_SLUG = "default";

const STREAM_FLUSH_MS = 50;
const PRIME_REQUEST_TIMEOUT_MS = 15_000;
const PRIME_SESSION_TIMEOUT_MS = 60_000;
const PRIME_UNSOLICITED_ACTIVITY_ERROR =
  "Prime started agent work outside an active T3 turn. The session was stopped to prevent invisible tool execution.";
// A failed or timed-out get_state is retried as error recovery, not polling:
// a read that answers busy is never repeated on a timer.
const SETTLE_PROBE_MAX_ATTEMPTS = 3;
const SETTLE_PROBE_RETRY_DELAY = Duration.millis(100);

const providerGoalsEqual = Schema.toEquivalence(Schema.NullOr(OrchestrationV2ProviderGoal));

/** A cron job (modes/agent-connection/types.ts AgentCronJob) that will fire again. */
const hasActiveJob = (entries: unknown, jobField?: string): boolean =>
  Array.isArray(entries) &&
  entries.some(
    (entry) =>
      recordString(jobField === undefined ? entry : recordField(entry, jobField), "status") ===
      "active",
  );

// Prime keeps a disconnected client's worker alive for a 30 s grace period, and
// switch_session fails with SessionAlreadyActiveError (core/session-lease.ts)
// until that worker releases the session lease.
const PRIME_SESSION_ACTIVE_RETRY = Schedule.spaced(Duration.seconds(1)).pipe(
  Schedule.upTo({ duration: Duration.seconds(45) }),
);
const PRIME_SESSION_ALREADY_ACTIVE = /Session is already active in (.+?): /;

/**
 * ProviderAdapterError is a closed union in provider-core, so this travels as
 * the cause of ProviderAdapterResumeThreadError.
 */
class PrimeSessionLeaseConflictError extends Schema.TaggedError<PrimeSessionLeaseConflictError>()(
  "PrimeSessionLeaseConflictError",
  { sessionId: Schema.String },
) {
  override get message(): string {
    return `Prime session ${this.sessionId} is still open in another prime-agent process. Stop it with \`prime-agent stop ${this.sessionId}\` and try again.`;
  }
}

const PRIME_STRANDED_HISTORY: Record<PrimeStrandedLead, string> = {
  heartbeat: "a heartbeat continuation",
  goal: "a goal run",
  autonomous: "an autonomous-mode update",
  notice: "a Prime notice",
  output: "agent output",
};

/**
 * Prime's RPC `fork` cuts only before a user entry (modes/rpc/rpc-mode.ts
 * "fork", core/agent-session-runtime.ts fork), and RPC mode has no command
 * that cuts after any other entry. Travels as the cause of
 * ProviderAdapterRollbackThreadError or ProviderAdapterForkThreadError.
 */
class PrimeRollbackBoundaryError extends Schema.TaggedError<PrimeRollbackBoundaryError>()(
  "PrimeRollbackBoundaryError",
  {
    operation: Schema.Literals(["rollback", "fork"]),
    turnOrdinal: Schema.Number,
    lead: Schema.Literals(PRIME_STRANDED_LEADS),
  },
) {
  override get message(): string {
    const turn = `turn ${this.turnOrdinal} (${PRIME_STRANDED_HISTORY[this.lead]})`;
    const reason = `that turn added to the conversation before any user message, and Prime can only cut its session before a user message`;
    return this.operation === "rollback"
      ? `Prime cannot roll back past ${turn}: ${reason}. The thread is unchanged.`
      : `Prime cannot fork from before ${turn}: ${reason}. The source thread is unchanged.`;
  }
}

function primeSessionAlreadyActive(
  error: PrimeRpcError | PrimeRpcTimeoutError,
): { readonly activeSessionId: string | undefined } | undefined {
  if (error._tag !== "PrimeRpcError") return undefined;
  const match = error.detail?.match(PRIME_SESSION_ALREADY_ACTIVE);
  if (match === null || match === undefined) return undefined;
  return { activeSessionId: match[1] === "another process" ? undefined : match[1] };
}

/** Prime's agent_end has no `aborted` flag; an aborted run ends with an aborted assistant message. */
function primeRunAborted(agentEnd: PrimeRpcRecord): boolean {
  const messages = agentEnd["messages"];
  if (!Array.isArray(messages)) return false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (recordString(messages[index], "role") === "assistant") {
      return recordString(messages[index], "stopReason") === "aborted";
    }
  }
  return false;
}

const PRIME_MODEL_ERROR = "Prime reported a model error.";
const isPrimeRpcError = Schema.is(PrimeRpcError);

/** The transport's own diagnosis (for example the exit code) says why Prime died. */
function primeExitMessage(cause: Cause.Cause<unknown>): string {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (isPrimeRpcError(error) && error.exitHint !== undefined) return error.exitHint;
  const detail = isPrimeRpcError(error) ? error.detail : undefined;
  return detail === undefined
    ? "Prime process exited unexpectedly."
    : `Prime process exited unexpectedly: ${detail}.`;
}

function primeSessionIdFromPath(sessionPath: string): string {
  const name = sessionPath.replace(/\\/g, "/").split("/").pop() ?? sessionPath;
  return name.endsWith(".jsonl") ? name.slice(0, -".jsonl".length) : name;
}
export interface PrimeAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: PrimeSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
}

const MAX_STRUCTURED_TOOL_OUTPUT_BYTES = 64 * 1024;

function isBoundedStructuredToolValue(value: unknown): boolean {
  let bytes = MAX_STRUCTURED_TOOL_OUTPUT_BYTES;
  let nodes = 4_096;
  const visit = (entry: unknown, depth: number): boolean => {
    if (depth > 32 || --nodes < 0 || bytes < 0) return false;
    if (Array.isArray(entry)) {
      bytes -= 2 + entry.length;
      return entry.every((item) => visit(item, depth + 1));
    }
    if (Predicate.isObject(entry)) {
      bytes -= 2;
      for (const key in entry) {
        if (!Object.hasOwn(entry, key)) continue;
        if (key.length > bytes) return false;
        bytes -= Buffer.byteLength(JSON.stringify(key), "utf8") + 2;
        if (!visit(entry[key], depth + 1)) return false;
      }
      return bytes >= 0;
    }
    if (typeof entry === "string" && entry.length > bytes) return false;
    bytes -= Buffer.byteLength(JSON.stringify(entry) ?? "null", "utf8");
    return bytes >= 0;
  };
  return visit(value, 0);
}

function primeToolOutput(result: unknown, toolName: string): unknown {
  const rawContent = recordField(result, "content");
  const content = Array.isArray(rawContent)
    ? rawContent
    : typeof rawContent === "string"
      ? [{ type: "text", text: rawContent }]
      : [];
  let structured = recordField(result, "structuredContent");
  const details = recordField(result, "details");
  const isMcpResult =
    toolName.startsWith("mcp__") &&
    recordString(details, "server") !== undefined &&
    recordString(details, "tool") !== undefined &&
    Array.isArray(recordField(structured, "content"));
  if (isMcpResult) {
    structured = recordField(structured, "structuredContent");
  }
  if (typeof structured === "string" && structured === contentText(content)) {
    structured = undefined;
  }
  // Native read repeats its image and first text note as structured output. Drop that
  // exact mirror; when an extension adds metadata, keep it but drop the duplicate image
  // bytes, which tool details would otherwise show as base64 text.
  if (Predicate.isObject(structured) && typeof structured.data === "string") {
    const image = readToolOutputImage(structured);
    if (
      image !== null &&
      content.some((block) => {
        const match = readToolOutputImage(block);
        return match !== null && match.mimeType === image.mimeType && match.data === image.data;
      })
    ) {
      const note =
        recordString(
          content.find((block) => recordField(block, "type") === "text"),
          "text",
        ) ?? "";
      if (
        toolName === "read" &&
        Object.keys(structured).every((key) =>
          ["type", "data", "mimeType", "note"].includes(key),
        ) &&
        recordString(structured, "note") === note
      ) {
        structured = undefined;
      } else {
        const { data: _data, ...metadata } = structured;
        structured = metadata;
      }
    }
  }
  if (structured !== undefined && !isBoundedStructuredToolValue(structured)) {
    return {
      content: [
        ...content,
        {
          type: "text",
          text: "Structured output omitted because it exceeds the stored result limit.",
        },
      ],
    };
  }
  if (
    !isMcpResult &&
    structured === undefined &&
    content.every((block) => recordField(block, "type") === "text")
  ) {
    const text = contentText(content);
    return text.length > 0 ? text : undefined;
  }
  return {
    content,
    ...(structured === undefined ? {} : { structuredContent: structured }),
  };
}

function providerRef(
  nativeId: string,
  strength: "strong" | "weak" = "strong",
): OrchestrationV2ProviderRef {
  return { driver: PRIME_PROVIDER, nativeId, strength };
}

const PRIME_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

type PrimeMessageTokenUsage = Pick<
  OrchestrationV2ProviderTurnTokenUsage,
  "inputTokens" | "cachedInputTokens" | "outputTokens"
>;

interface PrimeStreamItemState {
  readonly nativeItemId: string;
  readonly kind: "assistant_message" | "reasoning";
  text: string;
  completed: boolean;
  flushScheduled: boolean;
  published: boolean;
  readonly startedAt: DateTime.Utc;
}

type PrimeCompactionStatus = "running" | "completed" | "failed" | "cancelled";

interface PrimeCompactionState {
  readonly nativeItemId: string;
  readonly startedAt: DateTime.Utc;
}

interface PrimeProviderRetryState {
  readonly retry: OrchestrationV2ProviderRetry;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinal: number;
}

function compactionTitle(status: PrimeCompactionStatus): string {
  switch (status) {
    case "running":
      return "Compacting context...";
    case "completed":
      return "Context compacted";
    case "failed":
      return "Context compaction failed";
    case "cancelled":
      return "Context compaction stopped";
  }
}

interface ActivePrimeTurn {
  readonly turnInput: ProviderAdapter.ProviderAdapterTurnInput;
  providerTurn: OrchestrationV2ProviderTurn;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinals: Map<string, number>;
  nextItemOrdinal: number;
  messageOrdinal: number;
  readonly streamItems: Map<string, PrimeStreamItemState>;
  readonly toolArgs: Map<string, unknown>;
  /** Accumulated ipython stream chunks, by tool call. */
  readonly toolOutput: Map<string, string>;
  /** Shell output bytes already streamed, by tool call. */
  readonly commandOutputBytes: Map<string, number>;
  readonly toolStartedAt: Map<string, DateTime.Utc>;
  /** Tool calls started without a matching end, by tool name, so a terminal can close them. */
  readonly openToolCalls: Map<string, string>;
  /** Calls shown while the model writes them, until Prime starts them. */
  readonly streamedToolCalls: Map<string, string>;
  /** Calls that Stop caught before Prime ran them, while a batch waited for approval. */
  stoppedAwaitingApproval?: Set<string>;
  /** Names of calls another tool made, such as from a nested tool call. */
  readonly nestedToolCalls: Map<string, string>;
  readonly streamToolBlocks: Map<
    number,
    { readonly toolCallId: string; readonly toolName: string; partialJson: string }
  >;
  interrupted: boolean;
  nativeAborted: boolean;
  sawAgentActivity: boolean;
  adoptedWake: boolean;
  readonly promptMayBeCommandOnly: boolean;
  /**
   * Prime's built-in session commands (`compact`, `refine`, ...) this turn's
   * prompt or accepted steers named. Only these may fail the turn: Prime also
   * reports self-started refinement through the same frames.
   */
  readonly sessionCommands: Set<string>;
  /** Hashes of the user entries this turn added to the session, in order. */
  readonly userEntryHashes: Array<string>;
  /** Steers Prime has accepted, in send order, that it has not echoed back yet. */
  readonly unreadSteers: Array<MessageId>;
  /** Set while the prompt that started the run has not been echoed; that echo is not a steer. */
  awaitingPromptEcho: boolean;
  /** The connection ended mid-turn, so a steer still unread may be gone. */
  transportLost: boolean;
  /** Stop dropped messages from Prime's queue, so a steer still unread is gone. */
  queueCleared: boolean;
  /** The first model-visible message this turn added; rollback can cut cleanly only before a user entry. */
  historyLead: Exclude<PrimeTurnLead, "none"> | null;
  latestCompactionAfterTokens: number | null;
  lastLiveUsedTokens: number | null;
  lastMessageUsage: PrimeMessageTokenUsage | undefined;
  /** Summed over the turn's assistant messages; `counted` of `messages` reported their tokens. */
  readonly usage: {
    messages: number;
    counted: number;
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
  };
  usedSubagents: boolean;
  /** Bumped by every transition that can make an in-flight `get_state` probe stale. */
  settleProbeGeneration: number;
  /** Cleared by a later `agent_start`: Prime runs goal and queued work as new runs. */
  sawAgentEnd: boolean;
  sessionCommandSeen: boolean;
  /**
   * A session command (`/goal status`, `/reload`) can finish without any
   * agent run, so its active action clearing is a settle trigger of its own.
   */
  sessionCommandDone: boolean;
  sawCompaction: boolean;
  activeCompaction: PrimeCompactionState | null;
  activeProviderRetry: PrimeProviderRetryState | null;
  /**
   * Between `auto_retry_start` and `auto_retry_end`. Prime sends the retry
   * after the failed run's `agent_end` and reports an idle `get_state` (no
   * active action) while it waits out the delay, so only this keeps the
   * turn open (core/agent-session.ts `_retryAfterDelay`).
   */
  autoRetryPending: boolean;
  failure: ReturnType<typeof makeProviderFailure> | null;
  rejectedPromptFailure: ReturnType<typeof makeProviderFailure> | null;
  /** The provider/model Prime reported on its latest assistant message. */
  reportedModel?: string;
}

interface PendingPrimePrompt {
  readonly nativeRequestId: string;
  readonly method: "select" | "confirm" | "input" | "editor";
  readonly questionId: string;
  readonly approvalKey: string;
  readonly toolCallId: string | undefined;
  readonly expiresAt: number | null;
  expirationFiber: Fiber.Fiber<void> | null;
  runtimeRequest: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode;
  readonly turnItem: OrchestrationV2TurnItem;
}

function primeApprovalRequestKind(title: string): "command" | "file-change" {
  const toolName = /^Allow (\S+)\?$/.exec(title)?.[1];
  return toolName !== undefined &&
    (PRIME_FILE_CHANGE_TOOLS as ReadonlyArray<string>).includes(toolName)
    ? "file-change"
    : "command";
}

function primeConfirmIsForTool(approvalKey: string, toolName: string, input: unknown): boolean {
  const title = `Allow ${toolName}?`;
  const sourceKey = toolName === "ipython" ? "code" : toolName === "bash" ? "command" : undefined;
  let text: string | undefined;
  if (sourceKey !== undefined && typeof input === "object" && input !== null) {
    const source = (input as Record<string, unknown>)[sourceKey];
    if (typeof source === "string") text = source;
  }
  if (text === undefined) {
    try {
      text = JSON.stringify(input, null, 2) ?? String(input);
    } catch {
      text = String(input);
    }
  }
  const prefix = `${title.length}:${title}`;
  return text.length <= 4_000
    ? approvalKey === `${prefix}${text}`
    : approvalKey.startsWith(`${prefix}${text.slice(0, 4_000)}\n... `);
}

interface PrimeThreadState {
  /** The last turn to end in this session; extension output that follows it lands here. */
  settledTurn?: ActivePrimeTurn;
  providerThread: OrchestrationV2ProviderThread;
  activeTurn: ActivePrimeTurn | null;
  /** Files an extension moved this thread off (ctx.newSession); queued turns may still name them. */
  readonly supersededSessionFiles: Set<string>;
}

const isLiveSessionOf = (state: PrimeThreadState, nativeId: string | null | undefined) =>
  nativeId === state.providerThread.nativeThreadRef?.nativeId ||
  (nativeId != null && state.supersededSessionFiles.has(nativeId));

interface PrimeRlmChildState {
  readonly turn: ActivePrimeTurn;
  readonly nativeId: string;
  readonly startedAt: DateTime.Utc;
  signature: string;
  terminal: boolean;
  /** Its session was replaced or its process died, so it cannot be running whatever Prime last said. */
  lost: boolean;
}

interface PrimeWake {
  readonly state: PrimeThreadState;
  readonly events: Array<PrimeRpcRecord>;
}

export const makePrimeAdapterV2 = Effect.fn("makePrimeAdapterV2")(function* (
  options: PrimeAdapterV2Options,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope;
  const fileSystem = yield* FileSystem.FileSystem;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const { continuationRequests } = options;

  const protocolError = (detail: string, payload?: unknown) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: PRIME_PROVIDER,
      detail,
      ...(payload === undefined ? {} : { payload }),
    });

  return ProviderAdapter.ProviderAdapter.of({
    instanceId: options.instanceId,
    driver: PRIME_PROVIDER,
    getCapabilities: Effect.fn("PrimeAdapter.getCapabilities")(function () {
      return Effect.succeed(PrimeProviderCapabilities);
    }),
    planSelectionTransition: Effect.fn("PrimeAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("PrimeAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterOpenSessionInput,
    ) {
      if (input.runtimePolicy.interactionMode === "plan")
        return yield* protocolError("Prime does not support dedicated Plan mode");
      const scope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? host.paths.cwd;
      const mcpSession = yield* mcpSessions.read(input.threadId);
      const provideCacheFs = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) =>
        effect.pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: PRIME_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        );
      // The extension owns both the optional MCP bridge and Prime's permission
      // hook. Materialize it even when this session has no MCP credential so
      // Supervised never silently degrades to unrestricted tool execution.
      const extensionPath = yield* provideCacheFs(
        materializePrimeT3McpExtension(host.paths.providerStatusCacheDir),
      );
      const resolvedLaunchArgs = resolvePrimeLaunchArgs(options.settings.launchArgs);
      if (!resolvedLaunchArgs.ok) {
        return yield* protocolError(resolvedLaunchArgs.message);
      }
      const launch = buildPrimeRpcLaunch({
        launchArgs: resolvedLaunchArgs.args,
        // PortScanner.AGENT_THREAD_ENV, as a literal because this package cannot reach apps/server.
        environment: {
          ...options.environment,
          ...Object.fromEntries(
            Object.entries(ProviderAdapter.runtimePolicyEnvironment(input.runtimePolicy)).map(
              ([name, value]) => [`${T3_WORKSPACE_ENV_PREFIX}${name}`, value],
            ),
          ),
          T3CODE_THREAD_ID: input.threadId,
          [LISTENER_OWNER_ENV]: listenerOwner(input.providerSessionId),
        },
        mcpSession,
        extensionPath,
        runtimeMode: input.runtimePolicy.runtimeMode,
      });
      const startConnection = Effect.fnUntraced(function* () {
        const connectionScope = yield* Scope.fork(scope);
        const scopedLaunch = yield* agentScope.wrap({
          command: options.settings.binaryPath || "prime-agent",
          args: launch.args,
          name: "prime-agent",
          threadId: input.threadId,
          env: launch.env,
        });
        const started: PrimeRpcConnection = yield* makePrimeRpcConnection({
          command: scopedLaunch.command,
          args: scopedLaunch.args,
          cwd,
          env: launch.env,
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(Scope.Scope, connectionScope),
        );
        // Prime's tools carry T3CODE_THREAD_ID, so port discovery must scan while Prime runs.
        const trackAgent = host.trackAgent;
        if (trackAgent !== undefined) {
          yield* Effect.acquireRelease(Effect.sync(trackAgent), (release) =>
            Effect.sync(release),
          ).pipe(Effect.provideService(Scope.Scope, connectionScope));
        }
        return { connection: started, scope: connectionScope };
      });
      let current = yield* startConnection().pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: PRIME_PROVIDER,
              providerSessionId: input.providerSessionId,
              cause,
            }),
        ),
      );
      let connection = current.connection;
      // Open while registration's lifecycle request can lose Prime, so the pump waits for the replacement.
      let registrationLifecycle: Deferred.Deferred<void> | null = null;
      const now = yield* DateTime.now;
      let sessionEntity: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: PRIME_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: input.modelSelection.model,
        capabilities: PrimeProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterEvent,
        ProviderAdapter.ProviderAdapterError | Cause.Done
      >();
      const pendingPrompts = new Map<string, PendingPrimePrompt>();
      const sessionApprovals = new Set<string>();
      // Prime confirm dialogs name no call. A call starts immediately before its dialog;
      // nested calls also start immediately before their own dialog.
      let lastStartedTool:
        | { readonly toolCallId: string; readonly toolName: string; readonly nested: boolean }
        | undefined;
      // Answering a dialog and terminalizing a turn both publish lifecycle
      // events. Prime can settle immediately after `extension_ui_response`, so
      // serialize the two paths to stop `turn.terminal` from overtaking the
      // dialog's own resolution updates.
      const sessionEventPermit = yield* Semaphore.make(1);
      let threadState: PrimeThreadState | null = null;
      let registrationAttempted = false;
      let lastNativeThreadId: string | null = null;
      let stopRequested = false;
      let unsolicitedActivityDetected = false;
      let pendingWake: PrimeWake | null = null;
      const rlmChildren = new Map<string, PrimeRlmChildState>();
      const hasRunningRlmChild = (owns: (turn: ActivePrimeTurn) => boolean = () => true) =>
        [...rlmChildren.values()].some(
          (child) => !child.terminal && !child.lost && owns(child.turn),
        );
      const loseRlmChildren = () => {
        for (const child of rlmChildren.values()) child.lost = true;
      };
      // Prime emits session_action_update only on change, so the latest
      // snapshot is session state that outlives any single turn.
      let latestSessionActions: PrimeSessionActionSnapshot | null = null;
      // The orchestrator drops provider_thread.updated outside a run, so a goal
      // Prime reports between runs is kept for the next registration or turn.
      // `undefined` means Prime has not reported one for this session.
      let latestGoal: OrchestrationV2ProviderGoal | null | undefined = undefined;
      // Prime reports schedules and heartbeats only when asked, so this is
      // refreshed at each settle and pins the idle release in between.
      let activeBackgroundJobs = false;
      let rollbackBarrier: Deferred.Deferred<
        void,
        ProviderAdapter.ProviderAdapterProtocolError
      > | null = null;
      let closed = false;
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          closed = true;
          pendingWake = null;
          if (rollbackBarrier !== null)
            yield* Deferred.fail(
              rollbackBarrier,
              protocolError("Prime session closed during rollback"),
            );
        }),
      );
      let appliedModel: string | null = null;
      let appliedThinking: string | null = null;
      // Recorded when sent, not when accepted: a name Prime rejects would be
      // rejected again before every prompt.
      let requestedSessionName: string | null = null;
      const outOfTurnExtensionErrors: Array<PrimeRpcRecord> = [];
      // Prime's own configured defaults, captured from the first `get_state` so
      // that selecting the displayed "Prime default" again can restore them. Prime
      // has no "unset" commands, so the baselines have to be replayed
      // explicitly.
      let baselineModel: { provider: string; modelId: string } | null = null;
      let baselineThinking: string | null = null;
      let contextWindow: number | null = null;
      const modelContextWindows = new Map<string, number>();
      let discoveredModels: ReadonlyArray<unknown> | null = null;
      // Prompt responses carry no id. Keep their session-wide send order and
      // owner so a late ack from a settled turn cannot affect the next turn.
      const pendingPromptResponses: Array<{
        readonly providerTurnId: OrchestrationV2ProviderTurn["id"] | null;
        readonly kind: "turn_start" | "steer" | "runtime_mode" | "inline_context";
        readonly messageId?: MessageId;
        readonly sessionCommand?: string | undefined;
      }> = [];
      let nextPromptId = 0;
      // A recovered Prime worker restarts from its launch environment, so a
      // mode that differs from the launch mode is re-sent before every turn.
      // `null` means a change was rejected and what Prime holds is unknown.
      const launchedRuntimeMode = primeRuntimeMode(input.runtimePolicy.runtimeMode);
      let heldRuntimeMode: PrimeRuntimeMode | null = launchedRuntimeMode;
      /** Callers hold `sessionEventPermit` so the ack cannot overtake its pending entry. */
      const sendRuntimeMode = (mode: PrimeRuntimeMode) =>
        connection.send({ type: "prompt", message: `/${PRIME_RUNTIME_MODE_COMMAND} ${mode}` }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              pendingPromptResponses.push({ providerTurnId: null, kind: "runtime_mode" });
              heldRuntimeMode = mode;
            }),
          ),
        );
      const sendPrompt = Effect.fnUntraced(function* (
        record: PrimeRpcRecord,
        inlineContextLength?: number,
      ) {
        const message = String(record["message"]);
        const ownText = message.slice(inlineContextLength ?? 0);
        const code = /\p{Sc}/u.test(ownText)
          ? markdownCodeRanges(ownText).filter(({ start, end }) =>
              /\p{Sc}/u.test(ownText.slice(start, end)),
            )
          : [];
        if (inlineContextLength !== undefined || code.length > 0) {
          const args = [
            inlineContextLength ?? 0,
            message.length,
            ...code.flatMap(({ start, end }) => [start, end]),
          ];
          // Prime runs an extension command before the next prompt. Its ack is id-less,
          // so keep a separate queue entry rather than associating it with the user turn.
          yield* connection
            .send({
              type: "prompt",
              id: `t3-inline-context-${nextPromptId++}`,
              message: `/${PRIME_T3_INLINE_CONTEXT_COMMAND} ${args.join(" ")}`,
            })
            .pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  pendingPromptResponses.push({ providerTurnId: null, kind: "inline_context" });
                }),
              ),
            );
        }
        yield* connection.send(record);
      });
      const emit = (event: ProviderAdapter.ProviderAdapterEvent) =>
        Queue.offer(events, event).pipe(Effect.asVoid);

      const emitSteerStatus = (
        turn: ActivePrimeTurn,
        messageId: MessageId,
        status: "pending" | "completed" | "cancelled",
        atPromptStart = false,
      ) =>
        emit({
          type: "steer.updated",
          driver: PRIME_PROVIDER,
          threadId: turn.turnInput.threadId,
          runId: turn.turnInput.runId,
          messageId,
          status,
          ...(atPromptStart ? { atPromptStart: true } : {}),
        });

      const updateProviderSession =
        /* Provider events include streaming deltas; avoid a span for each update. */
        Effect.fnUntraced(function* (
          status: OrchestrationV2ProviderSession["status"],
          lastError: string | null = sessionEntity.lastError,
        ) {
          const updatedAt = yield* DateTime.now;
          sessionEntity = { ...sessionEntity, status, lastError, updatedAt };
          yield* emit({
            type: "provider_session.updated",
            driver: PRIME_PROVIDER,
            providerSession: sessionEntity,
          });
        });

      const updateProviderThread =
        /* Provider events include streaming deltas; avoid a span for each update. */
        Effect.fnUntraced(function* (
          state: PrimeThreadState,
          patch: Partial<OrchestrationV2ProviderThread>,
        ) {
          const updatedAt = yield* DateTime.now;
          state.providerThread = { ...state.providerThread, ...patch, updatedAt };
          yield* emit({
            type: "provider_thread.updated",
            driver: PRIME_PROVIDER,
            providerThread: state.providerThread,
          });
        });

      const goalPatch = (state: PrimeThreadState): Partial<OrchestrationV2ProviderThread> =>
        latestGoal === undefined ||
        providerGoalsEqual(state.providerThread.goal ?? null, latestGoal)
          ? {}
          : { goal: latestGoal };

      const itemOrdinal = (turn: ActivePrimeTurn, nativeItemId: string): number => {
        const existing = turn.itemOrdinals.get(nativeItemId);
        if (existing !== undefined) return existing;
        const ordinal = turn.nextItemOrdinal++;
        turn.itemOrdinals.set(nativeItemId, ordinal);
        return ordinal;
      };

      const request = (record: PrimeRpcRecord, timeoutMs = PRIME_REQUEST_TIMEOUT_MS) =>
        connection.request(record, timeoutMs);

      const selectForSession = (record: PrimeRpcRecord, timeoutMs = PRIME_REQUEST_TIMEOUT_MS) =>
        requestUnsavedSelection(connection, record, timeoutMs);

      const nonNegativeInteger = (input: unknown, key: string): number | undefined => {
        const value = recordNumber(input, key);
        return value === undefined ? undefined : Math.max(0, Math.trunc(value));
      };

      const rememberModelContextWindow = (model: unknown): number | null => {
        const provider = recordString(model, "provider");
        const id = recordString(model, "id");
        const capacity = nonNegativeInteger(model, "contextWindow");
        if (provider !== undefined && id !== undefined && capacity !== undefined && capacity > 0) {
          modelContextWindows.set(`${provider}/${id}`, capacity);
          return capacity;
        }
        return null;
      };

      const lifecycleRequest = (record: PrimeRpcRecord) =>
        request(record, PRIME_SESSION_TIMEOUT_MS).pipe(
          // A local timeout does not cancel Prime's lifecycle hook. Retire the
          // process before fallback can race its eventual switch/new-session.
          Effect.tapError((error) =>
            Effect.logWarning("Prime session lifecycle request failed", {
              providerSessionId: input.providerSessionId,
              operation: record["type"],
              errorTag: error._tag,
            }),
          ),
          Effect.catchTags({
            PrimeRpcTimeoutError: (error) =>
              connection.terminate.pipe(Effect.andThen(Effect.fail(error))),
          }),
          Effect.onInterrupt(() => connection.terminate),
        );

      const resumeSession = (sessionPath: string) =>
        lifecycleRequest({ type: "switch_session", sessionPath }).pipe(
          Effect.retry({
            schedule: PRIME_SESSION_ACTIVE_RETRY,
            while: (error) => primeSessionAlreadyActive(error) !== undefined,
          }),
          Effect.catchTags({
            PrimeRpcError: (
              error,
            ): Effect.Effect<never, PrimeRpcError | PrimeSessionLeaseConflictError> => {
              const active = primeSessionAlreadyActive(error);
              if (active === undefined) return Effect.fail(error);
              const conflict = new PrimeSessionLeaseConflictError({
                sessionId: active.activeSessionId ?? primeSessionIdFromPath(sessionPath),
              });
              // ProviderTurnStartService logs only the error tag before it
              // falls back to a fresh native session, so say why here.
              return Effect.logWarning(conflict.message, {
                providerSessionId: input.providerSessionId,
                sessionId: conflict.sessionId,
              }).pipe(Effect.andThen(Effect.fail(conflict)));
            },
          }),
        );

      const tokenUsageFromStats = (
        stats: unknown,
        fallbackUsedTokens: number | null,
        messageUsage: PrimeMessageTokenUsage | undefined,
        updatedAt: DateTime.Utc,
      ): OrchestrationV2ProviderTurnTokenUsage | undefined => {
        const contextUsage = recordField(stats, "contextUsage");
        const maxTokens = nonNegativeInteger(contextUsage, "contextWindow");
        const usedTokens =
          nonNegativeInteger(contextUsage, "tokens") ?? fallbackUsedTokens ?? undefined;
        if (usedTokens === undefined || maxTokens === undefined || maxTokens === 0)
          return undefined;
        // Stats `tokens` are whole-session totals; the breakdown comes from the turn's last message.
        return { usedTokens, maxTokens, ...messageUsage, updatedAt: DateTime.formatIso(updatedAt) };
      };

      const readTokenUsage = (turn: ActivePrimeTurn, updatedAt: DateTime.Utc) =>
        request({ type: "get_session_stats" }, 2_000).pipe(
          Effect.map((stats) =>
            tokenUsageFromStats(
              stats,
              turn.latestCompactionAfterTokens,
              turn.lastMessageUsage,
              updatedAt,
            ),
          ),
          Effect.orElseSucceed(() => undefined),
        );

      // Prime counts uncached input, cache reads and cache writes separately; input includes all three.
      const messageTokenUsage = (usage: unknown): PrimeMessageTokenUsage => {
        const uncachedInputTokens = nonNegativeInteger(usage, "input");
        const cachedInputTokens = nonNegativeInteger(usage, "cacheRead");
        const outputTokens = nonNegativeInteger(usage, "output");
        return {
          ...(uncachedInputTokens === undefined
            ? {}
            : {
                inputTokens:
                  uncachedInputTokens +
                  (cachedInputTokens ?? 0) +
                  (nonNegativeInteger(usage, "cacheWrite") ?? 0),
              }),
          ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
          ...(outputTokens === undefined ? {} : { outputTokens }),
        };
      };

      const addMessageUsage = (turn: ActivePrimeTurn, usage: unknown) => {
        const input = nonNegativeInteger(usage, "input");
        const output = nonNegativeInteger(usage, "output");
        turn.usage.messages += 1;
        if (input === undefined || output === undefined) return;
        turn.usage.counted += 1;
        turn.usage.input += input;
        turn.usage.cacheRead += nonNegativeInteger(usage, "cacheRead") ?? 0;
        turn.usage.cacheWrite += nonNegativeInteger(usage, "cacheWrite") ?? 0;
        turn.usage.output += output;
      };

      const turnTokenUsage = (
        turn: ActivePrimeTurn,
        status: OrchestrationV2ProviderTurn["status"],
      ): TurnTokenUsage => {
        const { usage } = turn;
        if (usage.counted === 0) {
          return {
            usageScope: "main_agent",
            usageStatus: "unavailable",
            hasSubagents: turn.usedSubagents,
          };
        }
        return {
          usageScope: "main_agent",
          usageStatus:
            status === "completed" && usage.counted === usage.messages ? "complete" : "partial",
          inputTokens: usage.input + usage.cacheRead + usage.cacheWrite,
          cachedInputTokens: usage.cacheRead,
          cacheCreationTokens: usage.cacheWrite,
          outputTokens: usage.output,
          hasSubagents: turn.usedSubagents,
        };
      };

      /**
       * Pi 0.84.2+ (and so Prime) attaches the current message's cumulative usage to every streaming update.
       */
      const reportLiveUsage =
        /* Provider events include streaming deltas; avoid a span for each update. */
        Effect.fnUntraced(function* (turn: ActivePrimeTurn, usage: unknown) {
          const usedTokens = nonNegativeInteger(usage, "totalTokens");
          if (usedTokens !== undefined && usedTokens > 0) {
            turn.lastMessageUsage = messageTokenUsage(usage);
          }
          if (
            usedTokens === undefined ||
            usedTokens === 0 ||
            usedTokens === turn.lastLiveUsedTokens ||
            contextWindow === null ||
            contextWindow === 0
          ) {
            return;
          }
          turn.lastLiveUsedTokens = usedTokens;
          const updatedAt = yield* DateTime.now;
          yield* emit({
            type: "provider_turn.updated",
            driver: PRIME_PROVIDER,
            threadId: turn.turnInput.threadId,
            providerTurn: {
              ...turn.providerTurn,
              tokenUsage: {
                usedTokens,
                maxTokens: contextWindow,
                ...turn.lastMessageUsage,
                updatedAt: DateTime.formatIso(updatedAt),
              },
            },
          });
        });

      const baseItemFields = (
        turn: ActivePrimeTurn,
        nativeItemId: string,
        startedAt: DateTime.Utc,
        updatedAt: DateTime.Utc,
      ) => ({
        id: idAllocator.derive.turnItemFromProviderItem({
          driver: PRIME_PROVIDER,
          nativeItemId,
        }),
        threadId: turn.turnInput.threadId,
        runId: turn.turnInput.runId,
        nodeId: idAllocator.derive.nodeFromProviderItem({
          driver: PRIME_PROVIDER,
          nativeItemId,
        }),
        providerThreadId: turn.turnInput.providerThread.id,
        providerTurnId: turn.providerTurn.id,
        nativeItemRef: providerRef(nativeItemId),
        parentItemId: null,
        ordinal: itemOrdinal(turn, nativeItemId),
        startedAt,
        updatedAt,
      });

      const emitItemNode = (
        turn: ActivePrimeTurn,
        nativeItemId: string,
        kind: OrchestrationV2ExecutionNode["kind"],
        status: OrchestrationV2ExecutionNode["status"],
        startedAt: DateTime.Utc,
        completedAt: DateTime.Utc | null,
      ) =>
        emit({
          type: "node.updated",
          driver: PRIME_PROVIDER,
          node: {
            id: idAllocator.derive.nodeFromProviderItem({
              driver: PRIME_PROVIDER,
              nativeItemId,
            }),
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            parentNodeId: turn.turnInput.rootNodeId,
            rootNodeId: turn.turnInput.rootNodeId,
            kind,
            status,
            countsForRun: false,
            providerThreadId: turn.turnInput.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            nativeItemRef: providerRef(nativeItemId),
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt,
            completedAt,
          },
        });

      // Extensions can notify or send displayable messages after the turn that caused them ends.
      const extensionOutputTurn = () => threadState?.activeTurn ?? threadState?.settledTurn ?? null;

      const emitSystemNotice = Effect.fnUntraced(function* (
        turn: ActivePrimeTurn,
        nativeItemId: string,
        message: string,
        level?: "info" | "warning" | "error",
      ) {
        const emittedAt = yield* DateTime.now;
        // The ended turn's run no longer ingests, so the session persists late notices itself.
        const settled = threadState?.activeTurn !== turn;
        if (!settled) {
          yield* emitItemNode(turn, nativeItemId, "system", "completed", emittedAt, emittedAt);
        }
        yield* emit({
          type: "turn_item.updated",
          driver: PRIME_PROVIDER,
          ...(settled ? { sessionScoped: true } : {}),
          turnItem: {
            ...baseItemFields(turn, nativeItemId, emittedAt, emittedAt),
            ...(settled ? { nodeId: null } : {}),
            status: "completed",
            title: null,
            completedAt: emittedAt,
            type: "system_notice",
            message,
            ...(level === undefined ? {} : { level }),
          },
        });
      });

      // Prime's abort keeps queued steers and follow-ups for the next prompt, so Stop drops them
      // first. A Prime without clear_queue rejects it and keeps them.
      const clearNativeQueue = Effect.fnUntraced(function* (turn: ActivePrimeTurn) {
        const cleared = yield* request({ type: "clear_queue" }, 2_000).pipe(
          Effect.map((data) =>
            ["steering", "followUp"].flatMap((key) => {
              const texts = recordField(data, key);
              return Array.isArray(texts)
                ? texts.filter((text): text is string => typeof text === "string")
                : [];
            }),
          ),
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
        );
        if (cleared.length === 0) return;
        turn.queueCleared = true;
        yield* sessionEventPermit.withPermits(1)(
          threadState?.activeTurn === turn
            ? emitSystemNotice(
                turn,
                `queue-cleared:${turn.providerTurn.id}`,
                [
                  `Stop cleared ${cleared.length} queued ${cleared.length === 1 ? "message" : "messages"} Prime had not read:`,
                  // Image-only messages come back as empty text.
                  ...cleared.filter((text) => text.length > 0),
                ]
                  .join("\n\n")
                  .slice(0, 2_000),
              )
            : Effect.void,
        );
      });

      /** The agent wrote this prompt to itself, so it must never render as the user's words. */
      const emitAutonomousContinuation = Effect.fnUntraced(function* (
        turn: ActivePrimeTurn,
        continuation: PrimeAutonomousContinuation,
      ) {
        const emittedAt = yield* DateTime.now;
        const nativeItemId = `autonomous-continuation:${turn.providerTurn.id}:${turn.nextItemOrdinal}`;
        const messageId = idAllocator.derive.messageFromProviderItem({
          driver: PRIME_PROVIDER,
          nativeItemId,
        });
        yield* emit({
          type: "message.updated",
          driver: PRIME_PROVIDER,
          message: {
            id: messageId,
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            nodeId: turn.turnInput.rootNodeId,
            role: "user",
            text: continuation.text,
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: emittedAt,
            updatedAt: emittedAt,
          },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: PRIME_PROVIDER,
          turnItem: {
            ...baseItemFields(turn, nativeItemId, emittedAt, emittedAt),
            nodeId: turn.turnInput.rootNodeId,
            createdBy: "agent",
            creationSource: "provider",
            status: "completed",
            title: continuation.title,
            completedAt: emittedAt,
            type: "user_message",
            messageId,
            inputIntent: "steer",
            text: continuation.text,
            attachments: [],
          },
        });
      });
      const emitProviderRetry = Effect.fnUntraced(function* (
        turn: ActivePrimeTurn,
        providerRetry: PrimeProviderRetryState,
        status: "running" | "completed" | "failed" | "interrupted" | "cancelled",
        updatedAt: DateTime.Utc,
      ) {
        yield* emit({
          type: "turn_item.updated",
          driver: PRIME_PROVIDER,
          turnItem: makeProviderRetryTurnItem({
            driver: PRIME_PROVIDER,
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            nodeId: turn.turnInput.rootNodeId,
            providerThreadId: turn.turnInput.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            itemOrdinal: providerRetry.itemOrdinal,
            failure: providerRetry.failure,
            retry: providerRetry.retry,
            status,
            startedAt: providerRetry.startedAt,
            updatedAt,
          }),
        });
      });

      const compactionNativeItemId = (turn: ActivePrimeTurn): string =>
        `compaction:${turn.providerTurn.id}:${turn.nextItemOrdinal}`;

      const emitCompaction = Effect.fnUntraced(function* (
        turn: ActivePrimeTurn,
        compaction: PrimeCompactionState,
        status: PrimeCompactionStatus,
        details: {
          readonly summary?: string;
          readonly beforeTokenCount?: number;
          readonly afterTokenCount?: number;
        } = {},
      ) {
        const emittedAt = yield* DateTime.now;
        const completedAt = status === "running" ? null : emittedAt;
        yield* emitItemNode(
          turn,
          compaction.nativeItemId,
          "system",
          status,
          compaction.startedAt,
          completedAt,
        );
        yield* emit({
          type: "turn_item.updated",
          driver: PRIME_PROVIDER,
          turnItem: {
            ...baseItemFields(turn, compaction.nativeItemId, compaction.startedAt, emittedAt),
            status,
            title: compactionTitle(status),
            completedAt,
            type: "compaction",
            driver: PRIME_PROVIDER,
            ...details,
          },
        });
      });

      const emitStreamItem =
        /* Provider events include streaming deltas; avoid a span for each update. */
        Effect.fnUntraced(function* (
          turn: ActivePrimeTurn,
          item: PrimeStreamItemState,
          streaming: boolean,
        ) {
          const firstPublication = !item.published;
          item.published = true;
          const emittedAt = yield* DateTime.now;
          const base = baseItemFields(turn, item.nativeItemId, item.startedAt, emittedAt);
          // A running node never changes between flushes, and each re-emit costs a stored-node check.
          if (firstPublication || !streaming) {
            yield* emitItemNode(
              turn,
              item.nativeItemId,
              item.kind,
              streaming ? "running" : "completed",
              item.startedAt,
              streaming ? null : emittedAt,
            );
          }
          if (item.kind === "assistant_message") {
            const messageId = idAllocator.derive.messageFromProviderItem({
              driver: PRIME_PROVIDER,
              nativeItemId: item.nativeItemId,
            });
            // Message before its turn item lets the wire fuse both into one text delta.
            yield* emit({
              type: "message.updated",
              driver: PRIME_PROVIDER,
              message: {
                id: messageId,
                threadId: turn.turnInput.threadId,
                runId: turn.turnInput.runId,
                nodeId: base.nodeId,
                role: "assistant",
                text: item.text,
                attachments: [],
                streaming,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: item.startedAt,
                updatedAt: emittedAt,
              },
            });
            yield* emit({
              type: "turn_item.updated",
              driver: PRIME_PROVIDER,
              turnItem: {
                ...base,
                status: streaming ? "running" : "completed",
                title: null,
                completedAt: streaming ? null : emittedAt,
                type: "assistant_message",
                messageId,
                text: item.text,
                streaming,
              },
            });
            return;
          }
          yield* emit({
            type: "turn_item.updated",
            driver: PRIME_PROVIDER,
            turnItem: {
              ...base,
              status: streaming ? "running" : "completed",
              title: null,
              completedAt: streaming ? null : emittedAt,
              type: "reasoning",
              text: item.text,
              streaming,
            },
          });
        });

      const scheduleStreamFlush =
        /* Provider events include streaming deltas; avoid a span for each update. */
        Effect.fnUntraced(function* (turn: ActivePrimeTurn, item: PrimeStreamItemState) {
          if (item.flushScheduled || item.completed) return;
          item.flushScheduled = true;
          yield* Effect.sleep(Duration.millis(STREAM_FLUSH_MS)).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                item.flushScheduled = false;
                // Some models send an empty or "\n\n" text part on tool-use steps;
                // publishing it would leave an empty message.
                return item.completed || item.text.trim().length === 0
                  ? Effect.void
                  : emitStreamItem(turn, item, true);
              }),
            ),
            Effect.forkIn(scope),
          );
        });

      const streamItemId = (turn: ActivePrimeTurn, contentIndex: number) =>
        `${turn.providerTurn.id}:m${turn.messageOrdinal}:c${contentIndex}`;

      const streamItemFor = Effect.fnUntraced(function* (
        turn: ActivePrimeTurn,
        kind: PrimeStreamItemState["kind"],
        contentIndex: number,
      ) {
        const nativeItemId = streamItemId(turn, contentIndex);
        const existing = turn.streamItems.get(nativeItemId);
        if (existing !== undefined) return existing;
        const startedAt = yield* DateTime.now;
        const item: PrimeStreamItemState = {
          nativeItemId,
          kind,
          text: "",
          completed: false,
          flushScheduled: false,
          published: false,
          startedAt,
        };
        turn.streamItems.set(nativeItemId, item);
        itemOrdinal(turn, nativeItemId);
        return item;
      });

      const completeStreamItem = (
        turn: ActivePrimeTurn,
        item: PrimeStreamItemState,
        text?: string,
      ) =>
        Effect.suspend(() => {
          if (item.completed) return Effect.void;
          item.completed = true;
          if (text !== undefined && text.length > 0) item.text = text;
          // A block that was shown and then started again empty still replaces what it showed.
          return item.text.trim().length === 0 && !item.published
            ? Effect.void
            : emitStreamItem(turn, item, false);
        });

      const completeOpenStreamItems = (turn: ActivePrimeTurn) =>
        Effect.forEach(
          Array.from(turn.streamItems.values()).filter((item) => !item.completed),
          (item) => completeStreamItem(turn, item),
          { discard: true },
        );

      const emitCommandOutput = (turn: ActivePrimeTurn, toolCallId: string, chunk: string) =>
        emit({
          type: "command_output.delta",
          driver: PRIME_PROVIDER,
          threadId: turn.turnInput.threadId,
          itemId: idAllocator.derive.turnItemFromProviderItem({
            driver: PRIME_PROVIDER,
            nativeItemId: toolCallId,
          }),
          chunk,
        });

      // Prime's shell resends the whole output tail on every update; stored snapshots grow quadratically.
      const emitCommandOutputDelta = (turn: ActivePrimeTurn, toolCallId: string, result: unknown) =>
        Effect.suspend(() => {
          const text = contentText(recordField(result, "content"));
          const tail = Buffer.from(text, "utf8");
          const totalBytes =
            recordNumber(recordField(recordField(result, "details"), "truncation"), "totalBytes") ??
            tail.length;
          const previousBytes = turn.commandOutputBytes.get(toolCallId) ?? 0;
          turn.commandOutputBytes.set(toolCallId, totalBytes);
          if (totalBytes <= previousBytes) return Effect.void;
          let start = Math.max(0, tail.length - (totalBytes - previousBytes));
          while (start < tail.length && (tail[start]! & 0xc0) === 0x80) start++;
          const chunk = tail.subarray(start).toString("utf8");
          return chunk.length === 0 ? Effect.void : emitCommandOutput(turn, toolCallId, chunk);
        });

      const emitToolItem = Effect.fnUntraced(function* (
        turn: ActivePrimeTurn,
        event: PrimeRpcRecord,
        phase: "stream" | "start" | "update" | "end",
        closedStatus?: "interrupted" | "failed",
      ) {
        const toolCallId = recordString(event, "toolCallId");
        const toolName = recordString(event, "toolName") ?? "tool";
        if (toolCallId === undefined) return;
        const parentToolCallId = recordString(event, "parentToolCallId");
        if (phase === "stream") {
          turn.toolArgs.set(toolCallId, event["args"]);
          if (parentToolCallId !== undefined) turn.nestedToolCalls.set(toolCallId, toolName);
        } else if (phase === "start") {
          turn.toolArgs.set(toolCallId, event["args"]);
          turn.streamedToolCalls.delete(toolCallId);
          turn.openToolCalls.set(toolCallId, toolName);
          lastStartedTool = { toolCallId, toolName, nested: parentToolCallId !== undefined };
          if (parentToolCallId !== undefined) turn.nestedToolCalls.set(toolCallId, toolName);
        } else if (phase === "end") {
          turn.streamedToolCalls.delete(toolCallId);
          turn.openToolCalls.delete(toolCallId);
        }
        if (phase === "update" && (toolName === "bash" || toolName === "powershell")) {
          yield* emitCommandOutputDelta(turn, toolCallId, event["partialResult"]);
          return;
        }
        // ipython updates are single stream chunks, unlike the shell's cumulative ones.
        if (phase === "update" && toolName === "ipython") {
          const update = primeIpythonUpdate(event["partialResult"]);
          if (update.type === "progress") return;
          turn.toolOutput.set(toolCallId, (turn.toolOutput.get(toolCallId) ?? "") + update.text);
          yield* emitCommandOutput(turn, toolCallId, update.text);
          return;
        }
        const args = event["args"] ?? turn.toolArgs.get(toolCallId);
        const completed = phase === "end";
        const isError = event["isError"] === true;
        const resultRecord = completed ? event["result"] : event["partialResult"];
        const streamedOutput = toolName === "ipython" ? turn.toolOutput.get(toolCallId) : undefined;
        const emittedAt = yield* DateTime.now;
        const startedAt = turn.toolStartedAt.get(toolCallId) ?? emittedAt;
        turn.toolStartedAt.set(toolCallId, startedAt);
        // An edit is a file change from its first showing, before its path has been written.
        const mapped = primeToolItem({
          toolName,
          args:
            phase === "stream" && recordString(args, "file_path") === undefined
              ? { path: "file", ...(args as object) }
              : args,
          result: resultRecord,
          isError,
        });
        const mappedStatus = mapped?.type === "command_execution" ? mapped.status : undefined;
        const status = completed
          ? closedStatus !== undefined
            ? closedStatus
            : mappedStatus === "interrupted" || (isError && turn.interrupted)
              ? "interrupted"
              : isError || mappedStatus === "failed"
                ? "failed"
                : "completed"
          : "running";
        const base = baseItemFields(turn, toolCallId, startedAt, emittedAt);
        yield* emitItemNode(
          turn,
          toolCallId,
          "tool_call",
          status,
          startedAt,
          completed ? emittedAt : null,
        );
        const shared = {
          ...base,
          status,
          completedAt: completed ? emittedAt : null,
          title: toolName,
          ...(status === "interrupted" && turn.stoppedAwaitingApproval?.has(toolCallId)
            ? { toolNonExecutionKind: TOOL_STOPPED_AWAITING_APPROVAL }
            : {}),
        } as const;
        if (mapped?.type === "command_execution") {
          const { status: _status, ...item } = mapped;
          const output = item.output ?? streamedOutput;
          yield* emit({
            type: "turn_item.updated",
            driver: PRIME_PROVIDER,
            turnItem: { ...shared, ...item, ...(output === undefined ? {} : { output }) },
          });
        } else if (mapped?.type === "file_change") {
          yield* emit({
            type: "turn_item.updated",
            driver: PRIME_PROVIDER,
            turnItem: {
              ...shared,
              ...mapped,
              ...(mapped.changes === undefined ? {} : { changes: [...mapped.changes] }),
            },
          });
        } else {
          const output = primeToolOutput(resultRecord, toolName);
          yield* emit({
            type: "turn_item.updated",
            driver: PRIME_PROVIDER,
            turnItem: {
              ...shared,
              type: "dynamic_tool",
              ...mcpToolPresentation({ toolName }),
              toolName,
              input: args ?? {},
              ...(output === undefined ? {} : { output }),
            },
          });
        }
        if (completed && toolName === "ipython") {
          turn.toolOutput.delete(toolCallId);
          const fileChange = primeIpythonFileChange(resultRecord);
          if (fileChange !== undefined) {
            const nativeItemId = `${toolCallId}:diffs`;
            yield* emitItemNode(turn, nativeItemId, "tool_call", "completed", emittedAt, emittedAt);
            yield* emit({
              type: "turn_item.updated",
              driver: PRIME_PROVIDER,
              turnItem: {
                ...baseItemFields(turn, nativeItemId, emittedAt, emittedAt),
                status: "completed",
                completedAt: emittedAt,
                title: toolName,
                ...fileChange,
                ...(fileChange.changes === undefined ? {} : { changes: [...fileChange.changes] }),
              },
            });
          }
        }
        if (toolName === "subagent") {
          turn.usedSubagents = true;
          yield* emitSubagentTasks(turn, toolCallId, resultRecord, completed);
        }
      });
      const closeStreamedToolCalls = (turn: ActivePrimeTurn, status: "interrupted" | "failed") =>
        Effect.forEach(
          Array.from(turn.streamedToolCalls),
          ([toolCallId, toolName]) =>
            emitToolItem(turn, { type: "tool_execution_end", toolCallId, toolName }, "end", status),
          { discard: true },
        );

      const emitSubagentTasks = Effect.fnUntraced(function* (
        turn: ActivePrimeTurn,
        toolCallId: string,
        resultRecord: unknown,
        completed: boolean,
      ) {
        const results = recordField(recordField(resultRecord, "details"), "results");
        if (!Array.isArray(results)) return;
        const emittedAt = yield* DateTime.now;
        const parentNodeId = idAllocator.derive.nodeFromProviderItem({
          driver: PRIME_PROVIDER,
          nativeItemId: toolCallId,
        });
        for (const [index, result] of results.entries()) {
          const agent = recordString(result, "agent");
          const task = recordString(result, "task");
          if (agent === undefined || task === undefined) continue;
          const nativeTaskId = `${toolCallId}:subagent:${recordNumber(result, "step") ?? index}`;
          const subagentId = idAllocator.derive.nodeFromProviderItem({
            driver: PRIME_PROVIDER,
            nativeItemId: nativeTaskId,
          });
          const startedAt = turn.toolStartedAt.get(nativeTaskId) ?? emittedAt;
          turn.toolStartedAt.set(nativeTaskId, startedAt);
          const finished = completed || recordField(result, "finished") === true;
          const stopReason = recordString(result, "stopReason");
          const interrupted = finished && stopReason === "aborted";
          const failed =
            finished &&
            !interrupted &&
            ((recordNumber(result, "exitCode") ?? 0) !== 0 || stopReason === "error");
          const status = interrupted
            ? "interrupted"
            : failed
              ? "failed"
              : finished
                ? "completed"
                : "running";
          const outputText = primeSubagentOutput(result);
          const progress =
            !finished && outputText.length > 0 ? { progress: outputText.slice(0, 200) } : {};
          const resultText = finished && outputText.length > 0 ? outputText.slice(0, 10_000) : null;
          yield* emit({
            type: "subagent.updated",
            driver: PRIME_PROVIDER,
            subagent: {
              id: subagentId,
              threadId: turn.turnInput.threadId,
              runId: turn.turnInput.runId,
              parentNodeId,
              origin: "provider_native",
              createdBy: "agent",
              driver: PRIME_PROVIDER,
              providerInstanceId: options.instanceId,
              providerThreadId: turn.turnInput.providerThread.id,
              childThreadId: null,
              nativeTaskRef: providerRef(nativeTaskId),
              prompt: task,
              title: agent,
              model: recordString(result, "model") ?? null,
              status,
              ...progress,
              result: resultText,
              startedAt,
              completedAt: finished ? emittedAt : null,
              updatedAt: emittedAt,
            },
          });
          yield* emit({
            type: "turn_item.updated",
            driver: PRIME_PROVIDER,
            turnItem: {
              ...baseItemFields(turn, nativeTaskId, startedAt, emittedAt),
              status,
              title: agent,
              completedAt: finished ? emittedAt : null,
              type: "subagent",
              subagentId,
              origin: "provider_native",
              driver: PRIME_PROVIDER,
              providerInstanceId: options.instanceId,
              childThreadId: null,
              prompt: task,
              ...progress,
              result: resultText,
            },
          });
        }
      });

      const cancelPrompt = Effect.fn("PrimeAdapter.cancelPrompt")(function* (
        pending: PendingPrimePrompt,
        resolvedAt: DateTime.Utc,
      ) {
        if (pending.expirationFiber !== null) yield* Fiber.interrupt(pending.expirationFiber);
        yield* connection
          .send({
            type: "extension_ui_response",
            id: pending.nativeRequestId,
            cancelled: true,
          })
          .pipe(Effect.ignore);
        pending.runtimeRequest = {
          ...pending.runtimeRequest,
          status: "cancelled",
          resolvedAt,
        };
        yield* emit({
          type: "runtime_request.updated",
          driver: PRIME_PROVIDER,
          threadId: pending.node.threadId,
          runtimeRequest: pending.runtimeRequest,
        });
        yield* emit({
          type: "node.updated",
          driver: PRIME_PROVIDER,
          node: { ...pending.node, status: "cancelled", completedAt: resolvedAt },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: PRIME_PROVIDER,
          turnItem: {
            ...pending.turnItem,
            status: "cancelled",
            completedAt: resolvedAt,
            updatedAt: resolvedAt,
          },
        });
      });

      const cancelPendingPrompts = Effect.fn("PrimeAdapter.cancelPendingPrompts")(function* (
        resolvedAt: DateTime.Utc,
      ) {
        const pending = Array.from(pendingPrompts.values());
        pendingPrompts.clear();
        yield* Effect.forEach(pending, (prompt) => cancelPrompt(prompt, resolvedAt), {
          discard: true,
        });
      });

      const handleExtensionUiRequest = Effect.fnUntraced(function* (event: PrimeRpcRecord) {
        const method = recordString(event, "method");
        const nativeRequestId = recordString(event, "id");
        if (method === undefined) return;
        if (method === "notify") {
          const turn = extensionOutputTurn();
          const message = recordString(event, "message") ?? "";
          if (turn === null || message.length === 0) return;
          const notifyType = recordString(event, "notifyType");
          yield* emitSystemNotice(
            turn,
            `notify:${turn.providerTurn.id}:${turn.nextItemOrdinal}`,
            message,
            notifyType === "warning" || notifyType === "error" ? notifyType : "info",
          );
          return;
        }
        if (
          method !== "select" &&
          method !== "confirm" &&
          method !== "input" &&
          method !== "editor"
        ) {
          yield* Effect.logDebug("Ignoring prime-agent extension UI update.", { method });
          return;
        }
        if (nativeRequestId === undefined) return;
        const approvalTitle = recordString(event, "title") ?? "";
        const approvalKey = `${approvalTitle.length}:${approvalTitle}${recordString(event, "message") ?? ""}`;
        if (method === "confirm" && sessionApprovals.has(approvalKey)) {
          yield* connection.send({
            type: "extension_ui_response",
            id: nativeRequestId,
            confirmed: true,
          });
          return;
        }
        const state = threadState;
        const turn = state?.activeTurn ?? null;
        const createdAt = yield* DateTime.now;
        const timeout = recordNumber(event, "timeout");
        // Prime treats zero as no timeout and negative durations as immediate expiry.
        const expiresAt =
          timeout === undefined || timeout === 0
            ? null
            : DateTime.toEpochMillis(createdAt) + Math.max(0, timeout);
        const requestId = yield* idAllocator.allocate.runtimeRequest({
          driver: PRIME_PROVIDER,
          ...(turn === null ? {} : { providerTurnId: turn.providerTurn.id }),
          nativeRequestId,
        });
        const nodeId = idAllocator.derive.approvalNode({ requestId });
        const title = recordString(event, "title") ?? method;
        const threadId =
          turn?.turnInput.threadId ?? state?.providerThread.appThreadId ?? input.threadId;
        const providerThreadId = state?.providerThread.id ?? null;
        const providerTurnId = turn?.providerTurn.id ?? null;
        const runtimeRequest: OrchestrationV2RuntimeRequest = {
          id: requestId,
          nodeId,
          providerTurnId,
          nativeRequestRef: providerRef(nativeRequestId),
          kind: method === "confirm" ? "command" : "user_input",
          status: "pending",
          responseCapability: { type: "live", providerSessionId: input.providerSessionId },
          createdAt,
          resolvedAt: null,
        };
        const node: OrchestrationV2ExecutionNode = {
          id: nodeId,
          threadId,
          runId: turn?.turnInput.runId ?? null,
          parentNodeId: turn?.turnInput.rootNodeId ?? null,
          rootNodeId: turn?.turnInput.rootNodeId ?? nodeId,
          kind: method === "confirm" ? "approval_request" : "user_input_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId,
          providerTurnId,
          nativeItemRef: providerRef(nativeRequestId),
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: createdAt,
          completedAt: null,
        };
        const itemBase = {
          id: idAllocator.derive.approvalTurnItem({ requestId }),
          threadId,
          runId: turn?.turnInput.runId ?? null,
          nodeId,
          providerThreadId,
          providerTurnId,
          nativeItemRef: providerRef(nativeRequestId),
          parentItemId: null,
          ordinal: turn === null ? 0 : itemOrdinal(turn, nativeRequestId),
          status: "waiting" as const,
          title,
          startedAt: createdAt,
          completedAt: null,
          updatedAt: createdAt,
        };
        const turnItem: OrchestrationV2TurnItem =
          method === "confirm"
            ? {
                ...itemBase,
                type: "approval_request",
                requestId,
                requestKind: primeApprovalRequestKind(title),
                prompt: recordString(event, "message") ?? title,
              }
            : {
                ...itemBase,
                type: "user_input_request",
                requestId,
                questions: [primeQuestion(nativeRequestId, method, title, event)],
              };
        const pending: PendingPrimePrompt = {
          nativeRequestId,
          method,
          questionId: nativeRequestId,
          approvalKey,
          toolCallId:
            method === "confirm" &&
            lastStartedTool !== undefined &&
            !lastStartedTool.nested &&
            approvalTitle === `Allow ${lastStartedTool.toolName}?` &&
            turn !== null &&
            turn.openToolCalls.has(lastStartedTool.toolCallId)
              ? lastStartedTool.toolCallId
              : undefined,
          expiresAt,
          expirationFiber: null,
          runtimeRequest,
          node,
          turnItem,
        };
        pendingPrompts.set(String(requestId), pending);
        yield* emit({
          type: "runtime_request.updated",
          driver: PRIME_PROVIDER,
          threadId,
          runtimeRequest,
        });
        yield* emit({ type: "node.updated", driver: PRIME_PROVIDER, node });
        yield* emit({ type: "turn_item.updated", driver: PRIME_PROVIDER, turnItem });
        if (expiresAt !== null) {
          const now = yield* DateTime.now;
          pending.expirationFiber = yield* Effect.sleep(
            Duration.millis(Math.max(0, expiresAt - DateTime.toEpochMillis(now))),
          ).pipe(
            Effect.andThen(
              Queue.offer(connection.events, {
                type: "t3.ui_request_expired",
                requestId: String(requestId),
                pending,
              }),
            ),
            Effect.asVoid,
            Effect.forkIn(scope),
          );
        }
      });

      const emitExtensionError = Effect.fnUntraced(function* (event: PrimeRpcRecord) {
        const state = threadState;
        const turn = state?.activeTurn ?? null;
        if (turn === null) {
          outOfTurnExtensionErrors.push(event);
          return;
        }
        const emittedAt = yield* DateTime.now;
        const nativeItemId = `extension-error:${turn.providerTurn.id}:${turn.nextItemOrdinal}`;
        const extensionName = primeExtensionDisplayName(recordString(event, "extensionPath"));
        const extensionEvent = recordString(event, "event");
        const detail = recordString(event, "error")?.trim();
        const message = [
          `${extensionName} failed${extensionEvent === undefined ? "" : ` during ${extensionEvent}`}.`,
          detail === undefined || detail.length === 0 ? undefined : detail.slice(0, 2_000),
        ]
          .filter((part): part is string => part !== undefined)
          .join("\n\n");
        const failure = makeProviderFailure({
          message,
          class: "provider_error",
          retryable: false,
        });
        yield* emitItemNode(turn, nativeItemId, "system", "failed", emittedAt, emittedAt);
        yield* emit({
          type: "turn_item.updated",
          driver: PRIME_PROVIDER,
          turnItem: {
            ...baseItemFields(turn, nativeItemId, emittedAt, emittedAt),
            status: "failed",
            title: extensionName,
            completedAt: emittedAt,
            type: "error",
            failure,
          },
        });
      });

      const recordTurnEntries = (turn: ActivePrimeTurn) =>
        turn.providerTurn.nativeTurnRef === null
          ? null
          : {
              ...turn.providerTurn.nativeTurnRef,
              fingerprint: primeTurnFingerprint({
                lead: turn.historyLead ?? "none",
                hashes: turn.userEntryHashes,
              }),
            };

      // Published as entries land, so a fork or rewind can cut around a turn that is still running
      // or that a server crash left unfinalized.
      const publishTurnEntries = Effect.fnUntraced(function* (turn: ActivePrimeTurn) {
        turn.providerTurn = { ...turn.providerTurn, nativeTurnRef: recordTurnEntries(turn) };
        yield* emit({
          type: "provider_turn.updated",
          driver: PRIME_PROVIDER,
          threadId: turn.turnInput.threadId,
          providerTurn: turn.providerTurn,
        });
      });

      const finalizeTurn = Effect.fnUntraced(function* (state: PrimeThreadState, readUsage = true) {
        const turn = state.activeTurn;
        if (turn === null) return;
        state.activeTurn = null;
        state.settledTurn = turn;
        const interrupted = turn.interrupted || turn.nativeAborted;
        const completedAt = yield* DateTime.now;
        yield* completeOpenStreamItems(turn);
        // A tool cut off by a process exit, or by Stop's terminate before Prime
        // reports the abort, gets no tool_execution_end and would stay running.
        for (const [toolCallId, toolName] of [...turn.openToolCalls, ...turn.streamedToolCalls]) {
          yield* emitToolItem(
            turn,
            { type: "tool_execution_end", toolCallId, toolName },
            "end",
            interrupted ? "interrupted" : "failed",
          );
        }
        if (turn.activeCompaction !== null) {
          const status = interrupted ? "cancelled" : turn.failure === null ? "completed" : "failed";
          yield* emitCompaction(turn, turn.activeCompaction, status);
          turn.activeCompaction = null;
        }
        if (turn.activeProviderRetry !== null) {
          if (interrupted) {
            yield* emitProviderRetry(turn, turn.activeProviderRetry, "interrupted", completedAt);
            turn.activeProviderRetry = null;
          } else if (turn.failure === null) {
            yield* emitProviderRetry(turn, turn.activeProviderRetry, "completed", completedAt);
            turn.activeProviderRetry = null;
          }
        }
        yield* cancelPendingPrompts(completedAt);
        // A steer Stop could not clear stays queued and goes out with the next prompt.
        for (const messageId of turn.unreadSteers.splice(0)) {
          yield* emitSteerStatus(
            turn,
            messageId,
            turn.queueCleared || (turn.transportLost && !interrupted) ? "cancelled" : "completed",
          );
        }
        // Prime 1.0.0 has no get_entries (modes/rpc/rpc-mode.ts), so the ref stays
        // synthetic; its fingerprint is what rollback and fork match against
        // get_fork_messages.
        const nativeTurnRef = recordTurnEntries(turn);
        const tokenUsage = readUsage ? yield* readTokenUsage(turn, completedAt) : undefined;
        const failure = interrupted ? null : (turn.rejectedPromptFailure ?? turn.failure);
        const status = interrupted ? "interrupted" : failure !== null ? "failed" : "completed";
        yield* emit({
          type: "provider_turn.updated",
          driver: PRIME_PROVIDER,
          threadId: turn.turnInput.threadId,
          providerTurn: {
            ...turn.providerTurn,
            nativeTurnRef,
            status,
            completedAt,
            ...(tokenUsage === undefined ? {} : { tokenUsage }),
            turnTokenUsage: turnTokenUsage(turn, status),
            ...(turn.reportedModel === undefined ? {} : { model: turn.reportedModel }),
          },
        });
        yield* updateProviderThread(state, { status: "idle", ...goalPatch(state) });
        yield* updateProviderSession(
          failure !== null ? "error" : "ready",
          failure?.message ?? null,
        );
        if (failure !== null) {
          const failureItemId = `terminal-failure:${turn.providerTurn.id}`;
          if (turn.activeProviderRetry !== null) {
            yield* emitProviderRetry(
              turn,
              { ...turn.activeProviderRetry, failure },
              "failed",
              completedAt,
            );
          } else {
            yield* emit({
              type: "turn_item.updated",
              driver: PRIME_PROVIDER,
              turnItem: {
                ...baseItemFields(turn, failureItemId, completedAt, completedAt),
                status: "failed",
                title: null,
                completedAt,
                type: "error",
                failure,
              },
            });
          }
          yield* emit({
            type: "turn.terminal",
            driver: PRIME_PROVIDER,
            providerThreadId: state.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.turnInput.runOrdinal,
            failureItemOrdinal: itemOrdinal(turn, failureItemId),
            status: "failed",
            failure,
            ...(!closed && !stopRequested && hasRunningRlmChild((owner) => owner === turn)
              ? { childTurnsContinue: true }
              : {}),
            ...(turn.activeProviderRetry === null
              ? {}
              : {
                  retry: turn.activeProviderRetry.retry,
                  retryStartedAt: turn.activeProviderRetry.startedAt,
                }),
            threadDisposition: "reusable",
          });
        } else {
          yield* emit({
            type: "turn.terminal",
            driver: PRIME_PROVIDER,
            providerThreadId: state.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.turnInput.runOrdinal,
            status: interrupted ? "interrupted" : "completed",
            failure: null,
            threadDisposition: "reusable",
          });
        }
      });

      /**
       * Whether the session has schedules or heartbeats that will start runs on
       * their own. Read only at a turn's terminal transition, never on a
       * timer; an unanswered read keeps the last known answer.
       */
      const readBackgroundJobs = Effect.all(
        [request({ type: "list_schedules" }, 2_000), request({ type: "list_heartbeats" }, 2_000)],
        { concurrency: "unbounded" },
      ).pipe(
        Effect.map(
          ([schedules, heartbeats]) =>
            hasActiveJob(recordField(schedules, "jobs")) ||
            hasActiveJob(recordField(heartbeats, "heartbeats"), "job"),
        ),
        Effect.tapError((error) =>
          Effect.logDebug("Prime schedule probe failed.", { error: error.message }),
        ),
        Effect.orElseSucceed(() => undefined),
      );

      /**
       * For terminal paths that skip the idle probe while Prime stays alive: the run may have
       * created a schedule or heartbeat, and only the pin keeps T3's idle release from stopping
       * the worker (and Prime from cancelling those jobs). A terminating process needs no pin.
       */
      const refreshBackgroundJobs = Effect.gen(function* () {
        if (stopRequested || closed) return;
        const backgroundJobs = yield* readBackgroundJobs;
        if (backgroundJobs !== undefined) activeBackgroundJobs = backgroundJobs;
      });

      // Extensions can move Prime to another session file (ctx.newSession); resume that one.
      const adoptLiveSessionFile = (state: PrimeThreadState, stateData: unknown) => {
        const sessionFile = recordString(stateData, "sessionFile");
        const previousFile = state.providerThread.nativeThreadRef?.nativeId;
        if (sessionFile === undefined || sessionFile === previousFile) return;
        if (previousFile != null) state.supersededSessionFiles.add(previousFile);
        state.supersededSessionFiles.delete(sessionFile);
        state.providerThread = {
          ...state.providerThread,
          nativeThreadRef: providerRef(sessionFile),
        };
        lastNativeThreadId = sessionFile;
      };

      /** For Stop, which settles without the idle probe that otherwise reports the file. */
      const readLiveSessionFile = Effect.fnUntraced(function* (state: PrimeThreadState) {
        adoptLiveSessionFile(
          state,
          yield* request({ type: "get_state" }, 2_000).pipe(Effect.orElseSucceed(() => undefined)),
        );
      });

      const scheduleSettleProbe = (
        turn: ActivePrimeTurn,
        settleAfterAgentActivity = false,
        attempt = 1,
      ) => {
        const providerTurnId = turn.providerTurn.id;
        const settleProbeGeneration = turn.settleProbeGeneration;
        return request({ type: "get_state" }, 2_000).pipe(
          Effect.flatMap((data) => {
            const probed = decodePrimeState(data);
            return Option.isSome(probed) && isPrimeStateIdle(probed.value)
              ? readBackgroundJobs.pipe(Effect.map((backgroundJobs) => ({ data, backgroundJobs })))
              : Effect.succeed({ data, backgroundJobs: undefined });
          }),
          Effect.matchEffect({
            onSuccess: ({ data, backgroundJobs }) =>
              Queue.offer(connection.events, {
                type: "t3.settle_probe",
                providerTurnId,
                settleAfterAgentActivity,
                settleProbeGeneration,
                attempt,
                data,
                backgroundJobs,
              }),
            // A failed probe still has to reach the pump. Dropping it would
            // leave a command-only turn active forever, because Prime never emits
            // agent events for one.
            onFailure: (error) =>
              Queue.offer(connection.events, {
                type: "t3.settle_probe",
                providerTurnId,
                settleAfterAgentActivity,
                settleProbeGeneration,
                attempt,
                probeError: error.message,
              }),
          }),
          Effect.ignore,
          Effect.forkIn(scope),
        );
      };

      const sessionActionsBusy = (actions: PrimeSessionActionSnapshot | null): boolean =>
        actions !== null && (actions.active !== undefined || actions.queuedCount > 0);

      /**
       * Prime has no `agent_settled`, and `agent_end` is not idle: a goal, queued follow-up, or
       * session command can keep the session working. After a trigger (agent_end or a cleared
       * session command) the turn waits out busy pushed session actions, then confirms with one
       * `get_state`. Only transitions call this, never a timer.
       */
      const requestSettle = Effect.fn("PrimeAdapter.requestSettle")(function* (
        turn: ActivePrimeTurn,
      ) {
        if (!turn.sawAgentEnd && !turn.sessionCommandDone) return;
        if (sessionActionsBusy(latestSessionActions) || turn.activeCompaction !== null) return;
        if (turn.autoRetryPending && !turn.nativeAborted && !turn.interrupted) return;
        turn.settleProbeGeneration += 1;
        yield* scheduleSettleProbe(turn, true);
      });

      /**
       * An extension's input handler can consume a prompt or steer: Prime acks it but starts no run,
       * and unlike Pi it does not say so. A real run's events directly follow the ack, so this waits
       * behind them and costs an ordinary turn no extra `get_state`.
       */
      const recheckAfterPromptAck = (turn: ActivePrimeTurn) =>
        Queue.offer(connection.events, {
          type: "t3.prompt_acknowledged",
          providerTurnId: turn.providerTurn.id,
          settleProbeGeneration: turn.settleProbeGeneration,
        });

      /** An unacked prompt can still start a run, and `get_state` does not show it. */
      const awaitsPromptAck = (turn: ActivePrimeTurn) =>
        pendingPromptResponses.some(
          (pending) =>
            pending.providerTurnId === turn.providerTurn.id &&
            // Prime acks a prompt before its run's events, so activity already proves this one.
            (pending.kind === "steer" || !turn.sawAgentActivity),
        );

      /** Compaction can start after a trigger or as a command-only turn. */
      const settleAfterCompaction = (turn: ActivePrimeTurn) =>
        turn.sawAgentEnd || turn.sessionCommandDone
          ? requestSettle(turn)
          : turn.sawAgentActivity
            ? Effect.void
            : scheduleSettleProbe(turn);

      const stopPendingWake = Effect.fnUntraced(function* (wake: PrimeWake) {
        if (pendingWake !== wake || threadState !== wake.state || closed) return;
        pendingWake = null;
        stopRequested = true;
        yield* cancelPendingPrompts(yield* DateTime.now);
        yield* connection.terminate;
      });

      /**
       * An RLM child stays with the turn that first reported it, after that
       * turn's terminal too: a completed run keeps ingesting while a subagent it
       * owns is unsettled (RunExecutionService shouldStopProviderEventIngestion),
       * so a late update needs the original run, never a new turn.
       */
      const handleRlmChildUpdate = Effect.fnUntraced(function* (event: PrimeRpcRecord) {
        const frame = classifyPrimeEvent(event);
        if (frame._tag !== "Prime" || frame.frame.type !== "rlm_child_update") {
          yield* Effect.logDebug("Ignoring a malformed Prime rlm_child_update.");
          return;
        }
        const child = frame.frame.child;
        const view = primeRlmChildView(child);
        if (view === undefined) {
          yield* Effect.logDebug("Ignoring an RLM child with an unknown status.", {
            status: child.status,
          });
          return;
        }
        const known = rlmChildren.get(child.id);
        const signature = primeRlmChildSignature(child);
        if (known?.signature === signature) return;
        // "cancelled" is also Prime's removal signal (rlm.delete_subagent);
        // a child that already finished keeps its outcome.
        if (known?.terminal === true && view.status === "cancelled") return;
        const turn = known?.turn ?? threadState?.activeTurn ?? null;
        if (turn === null) {
          if (pendingWake !== null) {
            pendingWake.events.push(event);
            return;
          }
          yield* Effect.logDebug("Dropping an RLM child update with no turn to attach to.", {
            childId: child.id,
          });
          return;
        }
        const updatedAt = yield* DateTime.now;
        const record: PrimeRlmChildState = known ?? {
          turn,
          // Prime's child id is the child's session directory name
          // (`sub-<8 hex>`), unique only under its parent session.
          nativeId: `rlm:${turn.turnInput.providerThread.id}:${child.id}`,
          startedAt: updatedAt,
          signature,
          terminal: view.terminal,
          lost: false,
        };
        record.signature = signature;
        record.terminal = view.terminal;
        turn.usedSubagents = true;
        rlmChildren.set(child.id, record);
        const subagentId = idAllocator.derive.nodeFromProviderItem({
          driver: PRIME_PROVIDER,
          nativeItemId: record.nativeId,
        });
        const completedAt = view.terminal ? updatedAt : null;
        const progress = view.progress === undefined ? {} : { progress: view.progress };
        yield* emitItemNode(
          turn,
          record.nativeId,
          "subagent",
          view.status,
          record.startedAt,
          completedAt,
        );
        yield* emit({
          type: "subagent.updated",
          driver: PRIME_PROVIDER,
          subagent: {
            id: subagentId,
            threadId: turn.turnInput.threadId,
            runId: turn.turnInput.runId,
            parentNodeId: turn.turnInput.rootNodeId,
            origin: "provider_native",
            createdBy: "agent",
            driver: PRIME_PROVIDER,
            providerInstanceId: options.instanceId,
            providerThreadId: turn.turnInput.providerThread.id,
            childThreadId: null,
            nativeTaskRef: providerRef(record.nativeId),
            prompt: view.title,
            title: view.title,
            model: view.model,
            status: view.status,
            ...progress,
            result: view.result,
            startedAt: record.startedAt,
            completedAt,
            updatedAt,
          },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: PRIME_PROVIDER,
          turnItem: {
            ...baseItemFields(turn, record.nativeId, record.startedAt, updatedAt),
            status: view.status,
            title: view.title,
            completedAt,
            type: "subagent",
            subagentId,
            origin: "provider_native",
            driver: PRIME_PROVIDER,
            providerInstanceId: options.instanceId,
            childThreadId: null,
            prompt: view.title,
            ...progress,
            result: view.result,
          },
        });
      });

      const handleSessionEvent = Effect.fnUntraced(function* (event: PrimeRpcRecord) {
        if (event["type"] === "rlm_child_update") return yield* handleRlmChildUpdate(event);
        // Model-selection hooks can await a dialog before startTurn can claim
        // a wake. Keep interactive requests session-scoped until a turn owns
        // them; buffer native output and notifications for that turn.
        const interactiveUiRequest =
          event["type"] === "extension_ui_request" &&
          ["select", "confirm", "input", "editor"].includes(String(event["method"]));
        if (
          threadState?.activeTurn === null &&
          pendingWake !== null &&
          !interactiveUiRequest &&
          !String(event["type"]).startsWith("t3.") &&
          event["type"] !== "response" &&
          event["type"] !== "session_action_update"
        ) {
          pendingWake.events.push(event);
          if (event["type"] === "agent_start") yield* updateProviderSession("running", null);
          if (event["type"] === "agent_end") yield* updateProviderSession("ready", null);
          return;
        }
        const state = threadState;
        const turn = state?.activeTurn ?? null;
        switch (event["type"]) {
          case "agent_start": {
            if (
              turn === null &&
              state?.providerThread.appThreadId != null &&
              continuationRequests !== undefined &&
              !closed &&
              !stopRequested
            ) {
              const wake: PrimeWake = { state, events: [event] };
              pendingWake = wake;
              if (rollbackBarrier !== null) {
                yield* stopPendingWake(wake);
                return;
              }
              yield* updateProviderSession("running", null);
              yield* continuationRequests
                .offer({
                  threadId: state.providerThread.appThreadId,
                  providerThreadId: state.providerThread.id,
                  driver: PRIME_PROVIDER,
                  detail: null,
                  delivery: "adapter_buffered",
                  dispatchIfCurrent: (dispatch) =>
                    sessionEventPermit.withPermits(1)(
                      Effect.suspend(() =>
                        pendingWake === wake && threadState === state && !closed
                          ? dispatch.pipe(
                              Effect.asSome,
                              Effect.tapError(() => stopPendingWake(wake)),
                            )
                          : Effect.succeedNone,
                      ),
                    ),
                  clearIfCurrent: () => sessionEventPermit.withPermits(1)(stopPendingWake(wake)),
                })
                .pipe(Effect.tapError(() => stopPendingWake(wake)));
              return;
            }
            if (turn === null) {
              unsolicitedActivityDetected = true;
              yield* updateProviderSession("error", PRIME_UNSOLICITED_ACTIVITY_ERROR);
              yield* connection.terminate;
              return;
            }
            turn.sawAgentActivity = true;
            turn.nativeAborted = false;
            turn.sawAgentEnd = false;
            turn.sessionCommandDone = false;
            turn.settleProbeGeneration += 1;
            return;
          }
          case "message_start": {
            if (turn === null) return;
            const role = recordString(event["message"], "role");
            if (role === "assistant") {
              turn.sawAgentActivity = true;
              turn.messageOrdinal += 1;
            } else if (
              role === "user" &&
              primeAutonomousContinuation(event["message"]) === undefined
            ) {
              if (turn.awaitingPromptEcho) {
                turn.awaitingPromptEcho = false;
                return;
              }
              const readSteer = turn.unreadSteers.shift();
              if (readSteer !== undefined) {
                yield* emitSteerStatus(turn, readSteer, "completed", true);
              }
            }
            return;
          }
          case "message_update": {
            if (turn === null) return;
            turn.sawAgentActivity = true;
            // Prime sends auto_retry_end only after the message ends; streamed output is recovery.
            if (turn.activeProviderRetry !== null) {
              const recoveredAt = yield* DateTime.now;
              yield* emitProviderRetry(turn, turn.activeProviderRetry, "completed", recoveredAt);
              turn.activeProviderRetry = null;
            }
            yield* reportLiveUsage(turn, event["usage"]);
            const delta = event["assistantMessageEvent"];
            const deltaType = recordString(delta, "type");
            const contentIndex = recordNumber(delta, "contentIndex") ?? 0;
            if (deltaType === "text_start" || deltaType === "thinking_start") {
              // A provider that reconnects mid-block starts it again; its earlier text is abandoned.
              const restarted = turn.streamItems.get(streamItemId(turn, contentIndex));
              if (restarted !== undefined && !restarted.completed) restarted.text = "";
              return;
            }
            if (deltaType === "text_delta" || deltaType === "thinking_delta") {
              const item = yield* streamItemFor(
                turn,
                deltaType === "text_delta" ? "assistant_message" : "reasoning",
                contentIndex,
              );
              item.text += recordString(delta, "delta") ?? "";
              yield* scheduleStreamFlush(turn, item);
              return;
            }
            if (deltaType === "text_end" || deltaType === "thinking_end") {
              const item = yield* streamItemFor(
                turn,
                deltaType === "text_end" ? "assistant_message" : "reasoning",
                contentIndex,
              );
              yield* completeStreamItem(
                turn,
                item,
                recordString(delta, "content") ?? recordString(delta, "thinking"),
              );
              return;
            }
            if (deltaType === "toolcall_start") {
              const content = recordField(event["message"], "content");
              const block: unknown = Array.isArray(content) ? content[contentIndex] : undefined;
              const toolCallId = recordString(block, "id");
              const toolName = recordString(block, "name");
              if (!toolCallId || !toolName || toolName === "subagent") return;
              // The tool row is published at once, so text still held for its flush would land below it.
              for (let index = 0; index < contentIndex; index++) {
                const item = turn.streamItems.get(streamItemId(turn, index));
                if (item === undefined || item.completed || item.published) continue;
                if (item.text.trim().length > 0) yield* emitStreamItem(turn, item, true);
              }
              turn.streamToolBlocks.set(contentIndex, { toolCallId, toolName, partialJson: "" });
              turn.streamedToolCalls.set(toolCallId, toolName);
              yield* emitToolItem(turn, { toolCallId, toolName, args: {} }, "stream");
              return;
            }
            if (deltaType === "toolcall_delta") {
              const block = turn.streamToolBlocks.get(contentIndex);
              if (block === undefined) return;
              const chunk = recordString(delta, "delta") ?? "";
              block.partialJson += chunk;
              const fields = chunk.includes('"')
                ? extractStreamedToolField(block.partialJson)
                : null;
              if (fields !== null) {
                turn.streamToolBlocks.delete(contentIndex);
                yield* emitToolItem(
                  turn,
                  { toolCallId: block.toolCallId, toolName: block.toolName, args: fields },
                  "stream",
                );
              } else if (block.partialJson.length >= STREAMED_TOOL_JSON_SCAN_LIMIT) {
                turn.streamToolBlocks.delete(contentIndex);
              }
              return;
            }
            return;
          }
          case "message_end": {
            const message = event["message"];
            const role = recordString(message, "role");
            if (turn === null) {
              const target = extensionOutputTurn();
              const text = role === "custom" ? primeCustomMessageNotice(message) : undefined;
              if (target !== null && text !== undefined) {
                yield* emitSystemNotice(
                  target,
                  `custom:${target.providerTurn.id}:${target.nextItemOrdinal}`,
                  text,
                  "info",
                );
              }
              return;
            }
            const lead = primeMessageLead(message);
            const leadsHistory = turn.historyLead === null && lead !== undefined;
            if (leadsHistory) turn.historyLead = lead;
            const userText = role === "user" ? contentText(recordField(message, "content")) : "";
            if (userText.length > 0) turn.userEntryHashes.push(primeUserEntryHash(userText));
            if (leadsHistory || userText.length > 0) yield* publishTurnEntries(turn);
            if (role === "user") {
              // Prime echoes every prompt and steer as a user message; only its
              // own autonomous continuations become items.
              const continuation = primeAutonomousContinuation(message);
              if (continuation !== undefined) yield* emitAutonomousContinuation(turn, continuation);
              return;
            }
            if (role === "assistant") {
              const usage = recordField(message, "usage");
              addMessageUsage(turn, usage);
              // Some providers stream zero usage and report it only on the finished message.
              yield* reportLiveUsage(turn, usage);
              const provider = recordString(message, "provider");
              const modelId = recordString(message, "model");
              if (provider && modelId) turn.reportedModel = `${provider}/${modelId}`;
            }
            if (role === "custom") {
              // A failed result row fails the turn; it is not also a notice.
              const failure = primeSessionCommandFailure(message, turn.sessionCommands);
              if (failure !== undefined) {
                if (turn.failure === null) {
                  turn.failure = makeProviderFailure({ message: failure, class: "provider_error" });
                }
                return;
              }
              if (primeCustomMessageHidden(message)) return;
              // Gate rows can arrive as bare message pairs between runs while the
              // autonomous action keeps the turn open.
              const notice = primeAutonomousNotice(message);
              if (notice !== undefined) {
                yield* emitSystemNotice(
                  turn,
                  `autonomous:${turn.providerTurn.id}:${turn.nextItemOrdinal}`,
                  notice,
                );
                return;
              }
              const notification = primeHeartbeatNotification(message);
              if (notification !== undefined) {
                const emittedAt = yield* DateTime.now;
                const nativeItemId = `heartbeat:${turn.providerTurn.id}:${turn.nextItemOrdinal}`;
                yield* emitItemNode(
                  turn,
                  nativeItemId,
                  "system",
                  "completed",
                  emittedAt,
                  emittedAt,
                );
                yield* emit({
                  type: "turn_item.updated",
                  driver: PRIME_PROVIDER,
                  turnItem: {
                    ...baseItemFields(turn, nativeItemId, emittedAt, emittedAt),
                    status: "completed",
                    title: "Heartbeat",
                    completedAt: emittedAt,
                    type: "notification",
                    ...notification,
                  },
                });
                return;
              }
              const customNotice = primeCustomMessageNotice(message);
              if (customNotice !== undefined) {
                yield* emitSystemNotice(
                  turn,
                  `custom:${turn.providerTurn.id}:${turn.nextItemOrdinal}`,
                  customNotice,
                );
              }
              return;
            }
            if (role !== "assistant") return;
            yield* completeOpenStreamItems(turn);
            turn.streamToolBlocks.clear();
            const stopReason = recordString(message, "stopReason");
            // Prime runs a reply's tool calls unless it ended in an error or an abort.
            if (stopReason === "error" || stopReason === "aborted") {
              yield* closeStreamedToolCalls(
                turn,
                stopReason === "aborted" || turn.interrupted ? "interrupted" : "failed",
              );
            }
            if (stopReason === "error" && turn.failure === null) {
              turn.failure = makeProviderFailure({
                message: primeErrorMessage(message) ?? PRIME_MODEL_ERROR,
                class: "provider_error",
              });
            }
            return;
          }
          case "tool_execution_start":
            if (turn !== null) {
              turn.sawAgentActivity = true;
              yield* emitToolItem(turn, event, "start");
            }
            return;
          case "tool_execution_update":
            if (turn !== null) yield* emitToolItem(turn, event, "update");
            return;
          case "tool_execution_end":
            if (turn !== null) yield* emitToolItem(turn, event, "end");
            return;
          case "compaction_start": {
            if (turn === null) return;
            turn.settleProbeGeneration += 1;
            turn.sawCompaction = true;
            if (turn.activeCompaction !== null) {
              yield* emitCompaction(turn, turn.activeCompaction, "cancelled");
            }
            const startedAt = yield* DateTime.now;
            const compaction = {
              nativeItemId: compactionNativeItemId(turn),
              startedAt,
            } satisfies PrimeCompactionState;
            turn.activeCompaction = compaction;
            yield* emitCompaction(turn, compaction, "running");
            return;
          }
          case "compaction_end": {
            if (turn === null) return;
            const observedAt = yield* DateTime.now;
            const compaction = turn.activeCompaction ?? {
              nativeItemId: compactionNativeItemId(turn),
              startedAt: observedAt,
            };
            turn.activeCompaction = null;
            const result = event["result"];
            if (result === null || result === undefined) {
              if (event["aborted"] === true) {
                yield* emitCompaction(turn, compaction, "cancelled");
                yield* settleAfterCompaction(turn);
                return;
              }
              const errorMessage =
                recordString(event, "errorMessage") ?? "Prime context compaction failed.";
              yield* emitCompaction(turn, compaction, "failed", {
                summary: errorMessage.slice(0, 1_000),
              });
              yield* settleAfterCompaction(turn);
              return;
            }
            // An overflow can surface as a model error (`message_end` with stopReason error)
            // before Prime compacts and retries the turn. Clear that failure only when Prime
            // confirms the retry; a non-retrying compaction must not erase an exhausted retry.
            if (event["willRetry"] === true) turn.failure = null;
            turn.latestCompactionAfterTokens =
              nonNegativeInteger(result, "estimatedTokensAfter") ?? null;
            const summary = recordString(result, "summary");
            const beforeTokenCount = nonNegativeInteger(result, "tokensBefore");
            const afterTokenCount = nonNegativeInteger(result, "estimatedTokensAfter");
            yield* emitCompaction(turn, compaction, "completed", {
              ...(summary === undefined ? {} : { summary }),
              ...(beforeTokenCount === undefined ? {} : { beforeTokenCount }),
              ...(afterTokenCount === undefined ? {} : { afterTokenCount }),
            });
            yield* settleAfterCompaction(turn);
            return;
          }
          case "auto_retry_start": {
            if (turn === null) return;
            const emittedAt = yield* DateTime.now;
            const attempt = Math.max(1, Math.trunc(recordNumber(event, "attempt") ?? 1));
            const maxAttempts = Math.max(
              attempt,
              Math.trunc(recordNumber(event, "maxAttempts") ?? attempt),
            );
            const retryDelayMs = Math.max(0, Math.trunc(recordNumber(event, "delayMs") ?? 0));
            const failure = makeProviderFailure({
              message: recordString(event, "errorMessage") ?? "Prime provider request failed.",
              class: "provider_error",
              retryable: true,
            });
            const current = turn.activeProviderRetry;
            const providerRetry = {
              retry: { attempt, maxAttempts, retryDelayMs },
              failure,
              startedAt: current?.startedAt ?? emittedAt,
              itemOrdinal:
                current?.itemOrdinal ??
                itemOrdinal(turn, `terminal-failure:${turn.providerTurn.id}`),
            } satisfies PrimeProviderRetryState;
            turn.activeProviderRetry = providerRetry;
            turn.autoRetryPending = true;
            // A probe sent on the failed run's agent_end would answer idle.
            turn.settleProbeGeneration += 1;
            yield* emitProviderRetry(turn, providerRetry, "running", emittedAt);
            return;
          }
          case "auto_retry_end": {
            if (turn === null) return;
            turn.autoRetryPending = false;
            const emittedAt = yield* DateTime.now;
            if (event["success"] === true) {
              // Prime reports the failed attempt as a model error before
              // retrying, so leaving that failure in place would make the
              // settle terminalize a successful turn as failed.
              if (turn.activeProviderRetry !== null) {
                const attempt = Math.max(
                  1,
                  Math.trunc(
                    recordNumber(event, "attempt") ?? turn.activeProviderRetry.retry.attempt,
                  ),
                );
                const recoveredRetry = {
                  ...turn.activeProviderRetry,
                  retry: { ...turn.activeProviderRetry.retry, attempt },
                };
                yield* emitProviderRetry(turn, recoveredRetry, "completed", emittedAt);
                turn.activeProviderRetry = null;
              }
              turn.failure = null;
              return;
            }
            const failure = makeProviderFailure({
              message: recordString(event, "finalError") ?? "Prime auto-retry failed.",
              class: "provider_error",
              retryable: false,
            });
            const attempt = Math.max(1, Math.trunc(recordNumber(event, "attempt") ?? 1));
            const current = turn.activeProviderRetry;
            const providerRetry = {
              retry: {
                attempt,
                maxAttempts: current?.retry.maxAttempts ?? attempt,
                retryDelayMs: current?.retry.retryDelayMs ?? null,
              },
              failure,
              startedAt: current?.startedAt ?? emittedAt,
              itemOrdinal:
                current?.itemOrdinal ??
                itemOrdinal(turn, `terminal-failure:${turn.providerTurn.id}`),
            } satisfies PrimeProviderRetryState;
            turn.activeProviderRetry = providerRetry;
            turn.failure = failure;
            yield* emitProviderRetry(turn, providerRetry, "failed", emittedAt);
            // Prime sends no further agent_end when it gives up.
            yield* requestSettle(turn);
            return;
          }
          case "extension_ui_request":
            yield* handleExtensionUiRequest(event);
            return;
          case "extension_error": {
            yield* emitExtensionError(event);
            return;
          }
          case "refine_failed": {
            // Self-started refinement also reports here; only a /refine turn owns it.
            if (turn === null || !turn.sessionCommands.has("refine") || turn.failure !== null)
              return;
            turn.failure = makeProviderFailure({
              message: recordString(event, "error") ?? "Prime refinement failed.",
              class: "provider_error",
            });
            return;
          }
          case "agent_end": {
            if (turn === null) return;
            if (turn.interrupted) {
              if (state === null) return;
              yield* readLiveSessionFile(state);
              yield* refreshBackgroundJobs;
              yield* finalizeTurn(state);
              return;
            }
            const awaitingPromptAck = pendingPromptResponses.some(
              (pending) =>
                pending.providerTurnId === turn.providerTurn.id && pending.kind === "turn_start",
            );
            // Prime acks a prompt before any of its run's events (rpc-mode.ts
            // buffers them behind the response), so an agent_end ahead of the
            // ack with no agent_start belongs to a run that ended earlier.
            if (awaitingPromptAck && !turn.adoptedWake && !turn.sawAgentActivity) return;
            turn.nativeAborted = primeRunAborted(event);
            turn.sawAgentEnd = true;
            if (!turn.nativeAborted) {
              const errorMessage = primeAgentEndErrorMessage(event);
              if (
                errorMessage !== undefined &&
                (turn.failure === null || turn.failure.message === PRIME_MODEL_ERROR)
              ) {
                turn.failure = makeProviderFailure({
                  message: errorMessage,
                  class: "provider_error",
                });
              } else if (turn.failure === null && primeAgentEndFailed(event)) {
                turn.failure = makeProviderFailure({
                  message: PRIME_MODEL_ERROR,
                  class: "provider_error",
                });
              }
            }
            if (turn.adoptedWake && awaitingPromptAck) return;
            yield* requestSettle(turn);
            return;
          }
          case "goal_update": {
            const frame = classifyPrimeEvent(event);
            if (frame._tag !== "Prime" || frame.frame.type !== "goal_update") {
              yield* Effect.logDebug("Ignoring a malformed Prime goal_update.");
              return;
            }
            latestGoal = primeProviderGoal(frame.frame.goal);
            if (state !== null && turn !== null) {
              const patch = goalPatch(state);
              if (patch.goal !== undefined) yield* updateProviderThread(state, patch);
            }
            return;
          }
          case "session_action_update": {
            const frame = classifyPrimeEvent(event);
            if (frame._tag !== "Prime" || frame.frame.type !== "session_action_update") {
              yield* Effect.logDebug("Ignoring a malformed Prime session_action_update.");
              return;
            }
            const actions = frame.frame.actions;
            latestSessionActions = actions;
            if (turn === null) return;
            if (actions.active?.kind === "session_command") {
              turn.sessionCommandSeen = true;
            } else if (turn.sessionCommandSeen) {
              turn.sessionCommandSeen = false;
              turn.sessionCommandDone = true;
            }
            if (sessionActionsBusy(actions)) {
              // A probe answered before Prime picked up this work is stale.
              turn.settleProbeGeneration += 1;
              return;
            }
            yield* requestSettle(turn);
            return;
          }
          case "response": {
            const command = recordString(event, "command");
            const pendingPrompt = command === "prompt" ? pendingPromptResponses.shift() : undefined;
            const responseTurn =
              pendingPrompt?.providerTurnId === turn?.providerTurn.id ? turn : null;
            if (event["success"] === true) {
              if (pendingPrompt?.sessionCommand !== undefined && responseTurn !== null) {
                responseTurn.sessionCommands.add(pendingPrompt.sessionCommand);
              } else if (pendingPrompt?.messageId !== undefined && responseTurn !== null) {
                // Prime answers a prompt before emitting what it caused, and says nothing
                // about queueing, so a steer is unread until Prime echoes it.
                responseTurn.unreadSteers.push(pendingPrompt.messageId);
                yield* emitSteerStatus(responseTurn, pendingPrompt.messageId, "pending");
              }
              // Deferred success ack. Command-only prompts (pure extension slash commands)
              // never start an agent run or emit `agent_end`, so probe for idleness. The probe
              // result is re-queued behind events Prime emitted before answering get_state,
              // which keeps the check stream-ordered.
              if (
                pendingPrompt?.kind === "turn_start" &&
                responseTurn !== null &&
                ((responseTurn.promptMayBeCommandOnly && !responseTurn.sawAgentActivity) ||
                  (responseTurn.adoptedWake &&
                    (responseTurn.sawAgentEnd || responseTurn.promptMayBeCommandOnly)))
              ) {
                yield* scheduleSettleProbe(responseTurn, responseTurn.adoptedWake);
              } else if (responseTurn !== null) {
                yield* recheckAfterPromptAck(responseTurn);
              }
              return;
            }
            if (event["success"] !== false) return;
            if (pendingPrompt?.kind === "inline_context") {
              yield* Effect.logWarning("Prime rejected inline prompt context.", {
                errorLength: recordString(event, "error")?.length,
              });
              return;
            }
            if (pendingPrompt?.kind === "runtime_mode") {
              heldRuntimeMode = null;
              yield* Effect.logWarning("Prime rejected a runtime mode change.", {
                errorLength: recordString(event, "error")?.length,
              });
              return;
            }
            if (command === "steer" || pendingPrompt?.kind === "steer") {
              // A rejected steer only means that one message was refused. The
              // turn it was aimed at is still running on Prime, so terminalizing
              // here would report a failure while output keeps streaming.
              yield* Effect.logWarning("Prime rejected a steer message.", {
                errorLength: recordString(event, "error")?.length,
              });
              if (responseTurn !== null) yield* recheckAfterPromptAck(responseTurn);
              return;
            }
            // An id-less error that answers no pending prompt is Prime's
            // post-acceptance prompt failure (modes/daemon/daemon-mode.ts
            // broadcasts it without the request id), a parse error, or an
            // unknown-command error. Each ends the open turn.
            const failedTurn =
              command === "prompt" && pendingPrompt?.kind === "turn_start"
                ? responseTurn
                : pendingPrompt === undefined && event["id"] === undefined
                  ? turn
                  : null;
            if (
              failedTurn !== null &&
              failedTurn.sawAgentActivity &&
              isPrimeBusyRejection(recordString(event, "error"))
            ) {
              yield* Effect.logWarning("Prime refused a message while busy; the turn continues.", {
                errorLength: recordString(event, "error")?.length,
              });
              return;
            }
            if (failedTurn !== null) {
              const failure = makeProviderFailure({
                message: recordString(event, "error") ?? "Prime rejected the prompt.",
                class: "provider_error",
              });
              if (failedTurn.adoptedWake && pendingPrompt?.kind === "turn_start") {
                failedTurn.rejectedPromptFailure = failure;
                failedTurn.sawAgentEnd = true;
                yield* scheduleSettleProbe(failedTurn, true);
              } else if (state !== null) {
                failedTurn.failure = failure;
                if (failedTurn.sawAgentActivity) yield* refreshBackgroundJobs;
                yield* finalizeTurn(state);
              }
            }
            return;
          }
          case "t3.ui_request_expired": {
            const requestId = recordString(event, "requestId");
            if (requestId === undefined) return;
            const pending = pendingPrompts.get(requestId);
            if (pending === undefined || pending !== event["pending"]) return;
            pendingPrompts.delete(requestId);
            yield* cancelPrompt(pending, yield* DateTime.now);
            return;
          }
          case "t3.flush_extension_errors": {
            for (const extensionError of outOfTurnExtensionErrors.splice(0)) {
              yield* emitExtensionError(extensionError);
            }
            return;
          }
          case "t3.rollback_barrier": {
            if (rollbackBarrier !== null && event["barrier"] === rollbackBarrier)
              yield* Deferred.succeed(rollbackBarrier, undefined);
            return;
          }
          case "t3.prompt_acknowledged": {
            // A transition since the ack settles the turn on its own.
            if (
              turn === null ||
              turn.providerTurn.id !== event["providerTurnId"] ||
              turn.settleProbeGeneration !== event["settleProbeGeneration"] ||
              awaitsPromptAck(turn)
            ) {
              return;
            }
            if (turn.sawAgentEnd || turn.sessionCommandDone) yield* requestSettle(turn);
            else if (!turn.sawAgentActivity) yield* scheduleSettleProbe(turn);
            return;
          }
          case "t3.settle_probe":
          case "t3.settle_probe_retry": {
            const settleAfterAgentActivity = event["settleAfterAgentActivity"] === true;
            const attempt = Math.max(1, Math.trunc(recordNumber(event, "attempt") ?? 1));
            // Any transition that bumps the generation (agent_start, compaction,
            // busy session actions) also cancels a pending retry here.
            if (
              state === null ||
              turn === null ||
              turn.providerTurn.id !== event["providerTurnId"] ||
              turn.settleProbeGeneration !== event["settleProbeGeneration"] ||
              (!settleAfterAgentActivity && turn.sawAgentActivity) ||
              turn.activeCompaction !== null ||
              // Its ack rechecks.
              awaitsPromptAck(turn)
            ) {
              return;
            }
            if (event["type"] === "t3.settle_probe_retry") {
              yield* scheduleSettleProbe(turn, settleAfterAgentActivity, attempt);
              return;
            }
            const probedState = decodePrimeState(event["data"]);
            const probeError =
              recordString(event, "probeError") ??
              (Option.isNone(probedState) ? "Prime get_state returned an unexpected shape." : null);
            if (probeError === null) {
              if (Option.isSome(probedState) && isPrimeStateIdle(probedState.value)) {
                if (typeof event["backgroundJobs"] === "boolean") {
                  activeBackgroundJobs = event["backgroundJobs"];
                }
                adoptLiveSessionFile(state, event["data"]);
                yield* finalizeTurn(state);
              }
              return;
            }
            yield* Effect.logWarning("Prime settle get_state failed.", {
              attempt,
              error: probeError,
            });
            if (attempt < SETTLE_PROBE_MAX_ATTEMPTS) {
              yield* Effect.sleep(SETTLE_PROBE_RETRY_DELAY).pipe(
                Effect.andThen(
                  Queue.offer(connection.events, {
                    type: "t3.settle_probe_retry",
                    providerTurnId: event["providerTurnId"],
                    settleAfterAgentActivity,
                    settleProbeGeneration: event["settleProbeGeneration"],
                    attempt: attempt + 1,
                  }),
                ),
                Effect.forkIn(scope),
              );
              return;
            }
            // Without an idle read nothing proves Prime finished, so the turn
            // cannot complete; the session stays usable for the next turn.
            const prior = turn.rejectedPromptFailure ?? turn.failure;
            const probeFailure = `Prime did not confirm that the turn finished: get_state failed ${attempt} times. ${probeError}`;
            turn.rejectedPromptFailure = null;
            turn.failure = makeProviderFailure({
              message: prior === null ? probeFailure : `${prior.message}\n\n${probeFailure}`,
              class: "provider_error",
            });
            yield* refreshBackgroundJobs;
            yield* finalizeTurn(state, false);
            return;
          }
          default: {
            const frame = classifyPrimeEvent(event);
            if (frame._tag === "Unknown") {
              yield* Effect.logDebug("Ignoring unknown prime-agent event.", { type: frame.type });
            }
            return;
          }
        }
      });

      yield* Effect.gen(function* () {
        while (true) {
          const active = connection;
          const event = yield* Queue.take(active.events).pipe(
            Effect.catch(
              Effect.fnUntraced(function* (error) {
                if (registrationLifecycle !== null) yield* Deferred.await(registrationLifecycle);
                if (active !== connection) return undefined;
                return yield* error;
              }),
            ),
          );
          if (event === undefined) continue;
          yield* sessionEventPermit.withPermits(1)(
            Effect.suspend(() => (active === connection ? handleSessionEvent(event) : Effect.void)),
          );
        }
      }).pipe(
        Effect.catchCause((cause) =>
          sessionEventPermit.withPermits(1)(
            Effect.gen(function* () {
              const state = threadState;
              // Prime ending while nothing is in flight or scheduled is an idle exit, not a failure.
              const idle =
                state !== null &&
                state.activeTurn === null &&
                pendingWake === null &&
                pendingPrompts.size === 0 &&
                !sessionActionsBusy(latestSessionActions) &&
                !activeBackgroundJobs &&
                !hasRunningRlmChild() &&
                registrationLifecycle === null &&
                rollbackBarrier === null;
              if (rollbackBarrier !== null)
                yield* Deferred.fail(
                  rollbackBarrier,
                  protocolError("Prime transport closed during rollback"),
                );
              pendingWake = null;
              loseRlmChildren();
              const interrupted = state?.activeTurn?.interrupted === true;
              const exitMessage = primeExitMessage(cause);
              if (state?.activeTurn != null) {
                state.activeTurn.failure = interrupted
                  ? null
                  : makeProviderFailure({
                      cause,
                      message: exitMessage,
                      class: "transport_error",
                    });
                state.activeTurn.transportLost = true;
                yield* finalizeTurn(state, false);
              } else {
                yield* cancelPendingPrompts(yield* DateTime.now);
              }
              if (unsolicitedActivityDetected) {
                yield* updateProviderSession("error", PRIME_UNSOLICITED_ACTIVITY_ERROR);
                yield* Queue.end(events);
              } else if (stopRequested || idle) {
                yield* updateProviderSession("stopped", null);
                yield* Queue.end(events);
              } else {
                yield* updateProviderSession(
                  "error",
                  interrupted ? "Prime process was stopped." : exitMessage,
                );
                yield* Queue.fail(
                  events,
                  new ProviderAdapter.ProviderAdapterEventStreamError({
                    driver: PRIME_PROVIDER,
                    providerSessionId: input.providerSessionId,
                    cause,
                  }),
                );
              }
            }),
          ),
        ),
        Effect.forkIn(scope),
      );

      // CLI --fork uses Prime's own session format and sets the destination cwd. RPC
      // switch_session/clone alone would retain the source cwd.
      const forkSessionIntoCwd = Effect.fnUntraced(function* <E = never>(
        sourceFile: string,
        /** Finds where to cut the copy; without it the whole session is kept. */
        forkBoundary?: (
          messages: ReadonlyArray<PrimeForkMessage>,
        ) => Effect.Effect<
          { readonly type: "fork"; readonly entryId: string } | { readonly type: "keep_all" },
          E
        >,
      ) {
        const forkLaunch = buildPrimeRpcLaunch({
          launchArgs: resolvedLaunchArgs.args,
          environment: options.environment,
          mcpSession: undefined,
          extensionPath: undefined,
          disableExtensions: true,
          disableTools: true,
        });
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const forkConnection = yield* makePrimeRpcConnection({
              command: options.settings.binaryPath || "prime-agent",
              args: [...forkLaunch.args, "--fork", sourceFile],
              cwd,
              env: forkLaunch.env,
            });
            yield* Stream.fromQueue(forkConnection.events).pipe(
              Stream.runDrain,
              Effect.ignore,
              Effect.forkScoped,
            );
            if (forkBoundary !== undefined) {
              const forkMessages = primeForkMessages(
                yield* forkConnection.request({ type: "get_fork_messages" }),
              );
              if (forkMessages === undefined)
                return yield* protocolError("Prime returned malformed fork messages");
              const boundary = yield* forkBoundary(forkMessages);
              if (boundary.type === "fork") {
                const result = yield* forkConnection.request({
                  type: "fork",
                  entryId: boundary.entryId,
                });
                if (recordField(result, "cancelled") === true) {
                  return yield* protocolError("A Prime extension cancelled the session fork");
                }
              }
            }
            const state = yield* forkConnection.request({ type: "get_state" });
            const file = recordString(state, "sessionFile");
            if (file === undefined || file === sourceFile) {
              return yield* protocolError("Prime fork did not create a distinct session file");
            }
            return file;
          }),
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      });

      // A workspace handoff restarts Prime in a new cwd, but the session header still names the old
      // one, and RPC switch_session has no cwd override.
      const sessionFileInCwd = Effect.fnUntraced(function* (sessionFile: string) {
        const header = yield* fileSystem.stream(sessionFile).pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.runHead,
          Effect.map(Option.getOrUndefined),
          Effect.orElseSucceed(() => undefined),
        );
        if (header === undefined) return sessionFile;
        const sessionCwd = recordString(Option.getOrUndefined(decodeSessionHeader(header)), "cwd");
        if (sessionCwd === undefined || sessionCwd === cwd) return sessionFile;
        const realCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
        if (sessionCwd === realCwd) return sessionFile;
        return yield* forkSessionIntoCwd(sessionFile);
      });

      const replaceConnection = Effect.fnUntraced(function* () {
        yield* Scope.close(current.scope, Exit.void);
        yield* sessionEventPermit.withPermits(1)(cancelPendingPrompts(yield* DateTime.now));
        current = yield* startConnection();
        connection = current.connection;
        // State that belonged to the retired process.
        pendingPromptResponses.length = 0;
        outOfTurnExtensionErrors.length = 0;
        // Extensions restart with the process; their startup notices belong to no turn.
        delete threadState?.settledTurn;
        heldRuntimeMode = launchedRuntimeMode;
        latestSessionActions = null;
        activeBackgroundJobs = false;
      });

      const discoverModels = Effect.fnUntraced(function* () {
        const modelsData = yield* request({ type: "get_available_models" }).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const models = recordField(modelsData, "models");
        if (Array.isArray(models)) {
          for (const model of models) rememberModelContextWindow(model);
          discoveredModels = models;
        }
      });

      const registerThread = Effect.fnUntraced(function* (
        threadInput: ProviderAdapter.ProviderAdapterEnsureThreadInput,
        publish = true,
      ) {
        if (rollbackBarrier !== null)
          return yield* protocolError("Cannot register a Prime thread during rollback");
        if (threadState !== null && threadState.activeTurn !== null) {
          return yield* protocolError("Cannot register a Prime thread while a turn is active");
        }
        if (pendingWake !== null) {
          const state = threadState;
          if (
            state !== null &&
            state === pendingWake.state &&
            state.providerThread.appThreadId === threadInput.threadId &&
            (threadInput.existingProviderThread === undefined ||
              threadInput.existingProviderThread.nativeThreadRef?.nativeId ===
                state.providerThread.nativeThreadRef?.nativeId)
          )
            return state.providerThread;
          return yield* protocolError(
            "Cannot switch Prime threads while native work is awaiting a turn",
          );
        }
        const existing = threadInput.existingProviderThread;
        const resumeId = existing?.nativeThreadRef?.nativeId;
        const needsNewSession = resumeId == null && registrationAttempted;
        registrationAttempted = true;
        if (resumeId != null || needsNewSession) {
          lastNativeThreadId = resumeId ?? lastNativeThreadId;
          // Even a failed lifecycle operation can change Prime's native session.
          // Never leave the old app binding or model defaults usable afterward.
          threadState = null;
          loseRlmChildren();
          latestGoal = undefined;
          appliedModel = null;
          appliedThinking = null;
          requestedSessionName = null;
          baselineModel = null;
          baselineThinking = null;
          contextWindow = null;
          const lifecycle =
            resumeId != null
              ? resumeSession(yield* sessionFileInCwd(resumeId))
              : lifecycleRequest({ type: "new_session" });
          const gate = yield* Deferred.make<void>();
          registrationLifecycle = gate;
          const result = yield* lifecycle.pipe(
            // A timeout or exit leaves no process for the fresh-session fallback.
            Effect.tapError(() =>
              Effect.gen(function* () {
                if (closed || stopRequested || unsolicitedActivityDetected) return;
                if (yield* connection.isDown) yield* replaceConnection().pipe(Effect.ignore);
              }),
            ),
            Effect.ensuring(
              Effect.suspend(() => {
                registrationLifecycle = null;
                return Deferred.succeed(gate, undefined);
              }),
            ),
          );
          if (recordField(result, "cancelled") === true) {
            return yield* protocolError("A Prime extension cancelled the session switch");
          }
        }
        // On a new thread this read waits for Prime to load its extensions.
        const stateData = yield* request({ type: "get_state" }, PRIME_SESSION_TIMEOUT_MS);
        const registeredState = decodePrimeState(stateData);
        if (Option.isSome(registeredState)) {
          latestSessionActions = registeredState.value.sessionActions ?? null;
          const goal = registeredState.value.goal;
          if (goal !== undefined) latestGoal = primeProviderGoal(goal);
        }
        if (discoveredModels === null) yield* discoverModels();
        contextWindow = rememberModelContextWindow(recordField(stateData, "model"));
        // Each baseline is captured independently, and only while nothing has
        // been applied yet, so a `get_state` that arrives after our own
        // selection cannot record that selection as Prime's default.
        if (baselineModel === null && appliedModel === null) {
          const stateModel = recordField(stateData, "model");
          const provider = recordString(stateModel, "provider");
          const modelId = recordString(stateModel, "id");
          if (provider !== undefined && modelId !== undefined) {
            baselineModel = { provider, modelId };
          }
        }
        if (baselineThinking === null && appliedThinking === null) {
          baselineThinking = recordString(stateData, "thinkingLevel") ?? null;
          appliedThinking = baselineThinking;
        }
        // switch_session accepts a file path, not Prime's display session UUID.
        const nativeId = recordString(stateData, "sessionFile");
        if (nativeId === undefined) {
          return yield* protocolError("get_state returned no persisted sessionFile", stateData);
        }
        if (needsNewSession && nativeId === lastNativeThreadId) {
          return yield* protocolError("Prime did not create a distinct session file");
        }
        lastNativeThreadId = nativeId;
        const createdAt = yield* DateTime.now;
        const providerThread: OrchestrationV2ProviderThread =
          existing !== undefined
            ? {
                ...existing,
                providerSessionId: input.providerSessionId,
                nativeThreadRef: providerRef(nativeId),
                ...(needsNewSession ? { nativeConversationHeadRef: null, contextUsage: null } : {}),
                ...(latestGoal === undefined ? {} : { goal: latestGoal }),
                status: "idle",
                updatedAt: createdAt,
              }
            : {
                id: idAllocator.derive.providerThread({
                  driver: PRIME_PROVIDER,
                  nativeThreadId: nativeId,
                }),
                driver: PRIME_PROVIDER,
                providerInstanceId: options.instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: providerRef(nativeId),
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                pendingBackgroundTasks: [],
                goal: latestGoal ?? null,
                createdAt,
                updatedAt: createdAt,
              };
        threadState = { providerThread, activeTurn: null, supersededSessionFiles: new Set() };
        if (publish)
          yield* emit({
            type: "provider_thread.updated",
            driver: PRIME_PROVIDER,
            providerThread,
          });
        return providerThread;
      });

      const applySelection = Effect.fnUntraced(function* (modelSelection: ModelSelection) {
        const thinking = getModelSelectionStringOptionValue(modelSelection, "thinking");
        // A Prime extension can change the model or thinking level without telling T3.
        // Confirm cached selections against Prime before skipping them.
        const inherits = modelSelection.model === PRIME_INHERIT_MODEL_SLUG;
        const modelCached = !inherits && modelSelection.model === appliedModel;
        // A model switch sets the thinking level again, so it has nothing to confirm.
        const switchesModel = inherits ? appliedModel !== null : !modelCached;
        let modelDrifted = false;
        if (
          !switchesModel &&
          (modelCached || (thinking !== undefined && thinking === appliedThinking))
        ) {
          const state = yield* request({ type: "get_state" });
          const stateModel = recordField(state, "model");
          const primeModel = `${recordString(stateModel, "provider")}/${recordString(stateModel, "id")}`;
          modelDrifted = modelCached && primeModel !== appliedModel;
          appliedThinking = recordString(state, "thinkingLevel") ?? null;
        }
        if (modelSelection.model === PRIME_INHERIT_MODEL_SLUG) {
          if (appliedModel !== null && baselineModel !== null) {
            // set_model awaits extension model_select hooks, which can be as slow as session hooks.
            const restoredModel = yield* selectForSession(
              { type: "set_model", ...baselineModel },
              PRIME_SESSION_TIMEOUT_MS,
            );
            appliedThinking = null;
            contextWindow = rememberModelContextWindow(restoredModel);
            appliedModel = null;
            const updatedAt = yield* DateTime.now;
            sessionEntity = { ...sessionEntity, model: PRIME_INHERIT_MODEL_SLUG, updatedAt };
            yield* emit({
              type: "provider_session.updated",
              driver: PRIME_PROVIDER,
              providerSession: sessionEntity,
            });
          }
          if (
            thinking === undefined &&
            baselineThinking !== null &&
            appliedThinking !== baselineThinking
          ) {
            yield* selectForSession({ type: "set_thinking_level", level: baselineThinking });
            appliedThinking = baselineThinking;
          }
        } else if (modelDrifted || modelSelection.model !== appliedModel) {
          // Extensions and models.json edits can add providers after the first discovery.
          if (findReportedPrimeModel(modelSelection.model, discoveredModels) === undefined) {
            yield* discoverModels();
          }
          const parsed = resolvePrimeModelSlug(modelSelection.model, discoveredModels);
          if (parsed === null) {
            return yield* protocolError(
              `Prime model '${modelSelection.model}' must use provider/model format`,
            );
          }
          const selectedModel = yield* selectForSession(
            { type: "set_model", provider: parsed.provider, modelId: parsed.modelId },
            PRIME_SESSION_TIMEOUT_MS,
          );
          // Prime carries the level over and clamps it to the target model.
          appliedThinking = null;
          contextWindow = rememberModelContextWindow(selectedModel);
          appliedModel = modelSelection.model;
          const updatedAt = yield* DateTime.now;
          sessionEntity = { ...sessionEntity, model: modelSelection.model, updatedAt };
          yield* emit({
            type: "provider_session.updated",
            driver: PRIME_PROVIDER,
            providerSession: sessionEntity,
          });
        }
        if (
          thinking !== undefined &&
          thinking !== appliedThinking &&
          PRIME_THINKING_LEVELS.has(thinking)
        ) {
          yield* selectForSession({ type: "set_thinking_level", level: thinking });
          appliedThinking = thinking;
        }
      });

      const resolvePromptPayload = Effect.fnUntraced(function* (
        text: string,
        attachments: ReadonlyArray<ChatAttachment>,
      ) {
        const images: Array<{ type: "image"; data: string; mimeType: string }> = [];
        const message = yield* providerMessageTextWithAttachmentPaths({
          text,
          attachments,
          resolveAttachmentPath: host.resolveAttachmentPath,
          resolveExtractedTextPath: host.resolveExtractedTextPath,
        });
        for (const attachment of attachments) {
          if (!isProviderNativeImageAttachment(attachment)) continue;
          const path = host.resolveAttachmentPath(attachment);
          if (path === null) continue;
          const bytes = yield* fileSystem.readFile(path);
          images.push({
            type: "image",
            data: Buffer.from(bytes).toString("base64"),
            mimeType: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
          });
        }
        return { message, images };
      });

      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        instanceId: options.instanceId,
        driver: PRIME_PROVIDER,
        providerSessionId: input.providerSessionId,
        get providerSession() {
          return sessionEntity;
        },
        events: Stream.fromQueue(events),
        backgroundTasksEndWithProcess: true,
        // An RLM child dies with the session's worker, so the session stays loaded for it.
        hasPendingBackgroundWork: Effect.sync(
          () => pendingWake !== null || activeBackgroundJobs || hasRunningRlmChild(),
        ),
        // Schedules can sit idle for hours, so they pin only the session's
        // idle release, never a run's ingestion.
        hasPendingBackgroundWorkForThread: (providerThread, probe) =>
          Effect.sync(
            () =>
              (pendingWake !== null && pendingWake.state.providerThread.id === providerThread.id) ||
              (probe?.includeSubagents === true &&
                hasRunningRlmChild(
                  (turn) => turn.turnInput.providerThread.id === providerThread.id,
                )),
          ),
        getModelContextWindow: (selection) => {
          if (selection.instanceId !== options.instanceId) return undefined;
          const slug =
            selection.model === PRIME_INHERIT_MODEL_SLUG
              ? baselineModel === null
                ? undefined
                : `${baselineModel.provider}/${baselineModel.modelId}`
              : selection.model;
          return slug === undefined ? undefined : modelContextWindows.get(slug);
        },
        ensureThread: (threadInput) =>
          registerThread(threadInput).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: PRIME_PROVIDER,
                  threadId: threadInput.threadId,
                  cause,
                }),
            ),
          ),
        resumeThread: (threadInput) =>
          registerThread({
            threadId:
              threadInput.threadId ?? threadInput.providerThread.appThreadId ?? input.threadId,
            modelSelection: threadInput.modelSelection ?? input.modelSelection,
            runtimePolicy: threadInput.runtimePolicy ?? input.runtimePolicy,
            existingProviderThread: threadInput.providerThread,
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: PRIME_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: threadInput.providerThread.id,
                  cause,
                }),
            ),
          ),
        compactThread: (turnInput) =>
          runtime.startTurn({
            ...turnInput,
            message: { ...turnInput.message, text: "/compact" },
          }),
        startTurn: Effect.fn("PrimeAdapter.startTurn")(
          function* (turnInput) {
            if (turnInput.runtimePolicy.interactionMode === "plan")
              return yield* protocolError("Prime does not support dedicated Plan mode");
            if (rollbackBarrier !== null)
              return yield* protocolError("Cannot start a Prime turn during rollback");
            const state = threadState;
            if (state === null) {
              return yield* protocolError("Prime session has no registered thread");
            }
            if (state.activeTurn !== null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: PRIME_PROVIDER,
                detail: `Prime provider thread ${turnInput.providerThread.id} already has an active turn`,
                reason: "previous_turn_active",
              });
            }
            if (!isLiveSessionOf(state, turnInput.providerThread.nativeThreadRef?.nativeId)) {
              return yield* protocolError("Prime turn requested for a different native session");
            }
            // The orchestrator adopts a fork under its already-allocated row.
            // Future session updates must retain that authoritative identity.
            const continuation =
              turnInput.message.createdBy === "agent" &&
              turnInput.message.creationSource === "provider";
            if (!continuation) yield* applySelection(turnInput.modelSelection);
            if (turnInput.appThread.title !== requestedSessionName) {
              requestedSessionName = turnInput.appThread.title;
              yield* request({ type: "set_session_name", name: requestedSessionName }).pipe(
                Effect.tapError((error) =>
                  Effect.logWarning("Prime rejected set_session_name; the turn continues.", {
                    error: error.message,
                  }),
                ),
                Effect.ignore,
              );
            }
            // Resolved before the turn is installed: a failure (an unreadable attachment) must
            // not leave `activeTurn` set and reject every later turn. Orchestration instructions
            // arrive via the T3 MCP extension's before_agent_start hook, never by wrapping the
            // user text, which would no longer start with "/" and stop slash commands expanding.
            const payload = continuation
              ? null
              : yield* resolvePromptPayload(turnInput.message.text, turnInput.message.attachments);
            const startedAt = yield* DateTime.now;
            const syntheticNativeTurnId = `${state.providerThread.id}:attempt:${turnInput.attemptId}`;
            const providerTurn: OrchestrationV2ProviderTurn = {
              id: idAllocator.derive.providerTurn({
                driver: PRIME_PROVIDER,
                nativeTurnId: syntheticNativeTurnId,
              }),
              providerThreadId: turnInput.providerThread.id,
              nodeId: turnInput.rootNodeId,
              runAttemptId: turnInput.attemptId,
              nativeTurnRef: providerRef(syntheticNativeTurnId, "weak"),
              ordinal: turnInput.providerTurnOrdinal,
              status: "running",
              startedAt,
              completedAt: null,
            };
            const initialSessionCommand =
              payload === null ? undefined : primeSessionCommandName(payload.message);
            const activeTurn: ActivePrimeTurn = {
              turnInput,
              providerTurn,
              startedAt,
              itemOrdinals: new Map(),
              nextItemOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
              messageOrdinal: 0,
              streamItems: new Map(),
              toolArgs: new Map(),
              toolOutput: new Map(),
              commandOutputBytes: new Map(),
              toolStartedAt: new Map(),
              openToolCalls: new Map(),
              streamedToolCalls: new Map(),
              nestedToolCalls: new Map(),
              streamToolBlocks: new Map(),
              interrupted: false,
              nativeAborted: false,
              sawAgentActivity: false,
              adoptedWake: false,
              promptMayBeCommandOnly: payload?.message.trimStart().startsWith("/") ?? false,
              sessionCommands: new Set(
                initialSessionCommand === undefined ? [] : [initialSessionCommand],
              ),
              userEntryHashes: [],
              unreadSteers: [],
              awaitingPromptEcho: false,
              transportLost: false,
              queueCleared: false,
              historyLead: null,
              latestCompactionAfterTokens: null,
              lastLiveUsedTokens: null,
              lastMessageUsage: undefined,
              usage: { messages: 0, counted: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
              usedSubagents: false,
              settleProbeGeneration: 0,
              sawAgentEnd: false,
              sessionCommandSeen: false,
              sessionCommandDone: false,
              sawCompaction: false,
              activeCompaction: null,
              activeProviderRetry: null,
              autoRetryPending: false,
              failure: null,
              rejectedPromptFailure: null,
            };
            if (payload !== null) yield* turnInput.onPromptOffer ?? Effect.void;
            // Only the install/send/start-event boundary excludes the event
            // pump. Earlier correlated requests must leave the pump free so
            // project trust, login, and session-switch dialogs can be shown
            // and answered instead of deadlocking the caller.
            yield* Effect.gen(function* () {
              if (
                threadState !== state ||
                state.activeTurn !== null ||
                closed ||
                stopRequested ||
                rollbackBarrier !== null ||
                !isLiveSessionOf(state, turnInput.providerThread.nativeThreadRef?.nativeId)
              ) {
                return yield* protocolError("Prime turn ownership changed before it could start");
              }
              const wake = pendingWake?.state === state ? pendingWake : null;
              if (wake !== null && wake.state.providerThread.appThreadId !== turnInput.threadId) {
                return yield* protocolError("Prime native wake belongs to a different app thread");
              }
              pendingWake = null;
              state.providerThread = {
                ...turnInput.providerThread,
                nativeThreadRef: state.providerThread.nativeThreadRef,
              };
              state.activeTurn = activeTurn;
              activeTurn.adoptedWake = wake !== null && !continuation;
              if (payload !== null) {
                const runtimeMode = primeRuntimeMode(turnInput.runtimePolicy.runtimeMode);
                if (runtimeMode !== heldRuntimeMode || runtimeMode !== launchedRuntimeMode) {
                  yield* sendRuntimeMode(runtimeMode);
                }
                yield* sendPrompt(
                  {
                    type: "prompt",
                    message: payload.message,
                    streamingBehavior: "steer",
                    ...(payload.images.length === 0 ? {} : { images: payload.images }),
                  },
                  turnInput.inlineContextLength,
                );
                activeTurn.awaitingPromptEcho = true;
                pendingPromptResponses.push({
                  providerTurnId: providerTurn.id,
                  kind: "turn_start",
                });
              }
              yield* emit({
                type: "provider_turn.updated",
                driver: PRIME_PROVIDER,
                threadId: turnInput.threadId,
                providerTurn,
              });
              yield* updateProviderThread(state, {
                status: "active",
                firstRunOrdinal: state.providerThread.firstRunOrdinal ?? turnInput.runOrdinal,
                lastRunOrdinal: turnInput.runOrdinal,
                ...goalPatch(state),
              });
              yield* updateProviderSession("running", null);
              if (wake !== null) {
                for (const event of wake.events) {
                  // The adopting prompt's ack decides when to probe.
                  if (!continuation && event["type"] === "agent_end") {
                    activeTurn.nativeAborted = primeRunAborted(event);
                    activeTurn.sawAgentEnd = true;
                    continue;
                  }
                  yield* handleSessionEvent(event);
                }
              } else if (continuation) {
                yield* finalizeTurn(state);
              }
              if (outOfTurnExtensionErrors.length > 0) {
                yield* Queue.offer(connection.events, { type: "t3.flush_extension_errors" });
              }
            }).pipe(
              sessionEventPermit.withPermits(1),
              Effect.tapError(() =>
                Effect.sync(() => {
                  if (state.activeTurn === activeTurn) state.activeTurn = null;
                }),
              ),
            );
            // Prime acks `prompt` only after slash-command expansion completes,
            // and extension commands may block on user dialogs indefinitely.
            // Rejections therefore return later as id-less response records
            // handled by the event pump.
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: PRIME_PROVIDER,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                  }),
              ),
            ),
        ),
        steerTurn: Effect.fn("PrimeAdapter.steerTurn")(
          function* (steerInput: ProviderAdapter.ProviderAdapterSteerInput) {
            const turn = threadState?.activeTurn ?? null;
            if (turn === null || turn.providerTurn.id !== steerInput.providerTurnId) {
              return yield* protocolError(`Prime turn ${steerInput.providerTurnId} is not active`);
            }
            const payload = yield* resolvePromptPayload(
              steerInput.message.text,
              steerInput.message.attachments,
            );
            // A `prompt` with streamingBehavior steer is atomic in Prime: it queues during a run
            // and starts a new one if settlement won the race; a direct `steer` after Prime went
            // idle stays queued forever. Fire-and-forget under the session permit, so a dialog
            // cannot block the turn and settlement cannot overtake the active-turn check.
            yield* sessionEventPermit.withPermits(1)(
              Effect.gen(function* () {
                if (threadState?.activeTurn !== turn) {
                  return yield* protocolError(
                    `Prime turn ${steerInput.providerTurnId} is not active`,
                  );
                }
                yield* sendPrompt({
                  type: "prompt",
                  message: payload.message,
                  streamingBehavior: "steer",
                  ...(payload.images.length === 0 ? {} : { images: payload.images }),
                });
                pendingPromptResponses.push({
                  providerTurnId: turn.providerTurn.id,
                  kind: "steer",
                  messageId: steerInput.message.messageId,
                  sessionCommand: primeSessionCommandName(payload.message),
                });
                turn.settleProbeGeneration += 1;
              }),
            );
          },
          (effect, steerInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver: PRIME_PROVIDER,
                    providerThreadId: steerInput.providerThread.id,
                    providerTurnId: steerInput.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),
        setRuntimeMode: ({ providerThread, runtimeMode }) =>
          sessionEventPermit
            .withPermits(1)(
              Effect.gen(function* () {
                if (
                  closed ||
                  stopRequested ||
                  threadState?.providerThread.id !== providerThread.id
                ) {
                  return;
                }
                const mode = primeRuntimeMode(runtimeMode);
                if (mode !== heldRuntimeMode) yield* sendRuntimeMode(mode);
              }),
            )
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: PRIME_PROVIDER,
                    detail: "Prime did not take the runtime mode change",
                    cause,
                  }),
              ),
            ),
        interruptTurn: Effect.fn("PrimeAdapter.interruptTurn")(
          function* (interruptInput) {
            const turn = threadState?.activeTurn ?? null;
            if (turn === null && interruptInput.requestRuntimeRestart === true) {
              if (pendingWake !== null)
                yield* sessionEventPermit.withPermits(1)(stopPendingWake(pendingWake));
              return;
            }
            if (turn === null || turn.providerTurn.id !== interruptInput.providerTurnId) {
              return yield* protocolError(
                `Prime turn ${interruptInput.providerTurnId} is not active`,
              );
            }
            turn.interrupted = true;
            const awaitingApproval = new Set<string>();
            for (const prompt of pendingPrompts.values()) {
              if (
                prompt.method !== "confirm" ||
                prompt.runtimeRequest.providerTurnId !== turn.providerTurn.id
              )
                continue;
              if (prompt.toolCallId !== undefined) {
                if (!turn.openToolCalls.has(prompt.toolCallId)) continue;
                // Prime asks about every call in a batch before it runs the first one.
                for (const id of turn.openToolCalls.keys()) {
                  if (!turn.nestedToolCalls.has(id)) awaitingApproval.add(id);
                }
                continue;
              }
              // Nested calls can start before an earlier one asks, so the dialog's text names
              // the call. Of equal calls the later one is waiting: the earlier was answered first.
              const nested = Array.from(turn.nestedToolCalls).findLast(
                ([id, toolName]) =>
                  turn.openToolCalls.has(id) &&
                  !awaitingApproval.has(id) &&
                  primeConfirmIsForTool(prompt.approvalKey, toolName, turn.toolArgs.get(id)),
              );
              if (nested !== undefined) awaitingApproval.add(nested[0]);
            }
            if (awaitingApproval.size > 0) turn.stoppedAwaitingApproval = awaitingApproval;
            yield* clearNativeQueue(turn);
            if (
              interruptInput.requestRuntimeRestart === true ||
              turn.sawAgentEnd ||
              turn.activeCompaction !== null
            ) {
              // Prime's generic abort does not cancel manual compaction. Terminate
              // so Stop covers user /compact as well as detached recovery compact.
              stopRequested = true;
              if (interruptInput.requestRuntimeRestart === true && !turn.sawAgentEnd) {
                yield* request({ type: "abort" }, 2_000).pipe(Effect.ignore);
              }
              // Holding the event permit lets a finalize that is already
              // running finish before the kill.
              yield* sessionEventPermit.withPermits(1)(
                Effect.gen(function* () {
                  const state = threadState;
                  if (state?.activeTurn === turn) {
                    // Probes answered before Stop may carry a file the extension already left.
                    turn.settleProbeGeneration += 1;
                    yield* readLiveSessionFile(state);
                  }
                  yield* connection.terminate;
                }),
              );
              return;
            }
            yield* request({ type: "abort" }).pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  turn.interrupted = false;
                  delete turn.stoppedAwaitingApproval;
                }),
              ),
            );
          },
          (effect, interruptInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterInterruptError({
                    driver: PRIME_PROVIDER,
                    providerThreadId: interruptInput.providerThread.id,
                    providerTurnId: interruptInput.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),
        respondToRuntimeRequest: Effect.fn("PrimeAdapter.respondToRuntimeRequest")(
          function* (requestInput) {
            const pending = pendingPrompts.get(String(requestInput.requestId));
            if (pending === undefined) {
              return yield* protocolError(
                `No pending Prime extension request ${requestInput.requestId}`,
              );
            }
            const answeredAt = yield* DateTime.now;
            if (
              pending.expiresAt !== null &&
              DateTime.toEpochMillis(answeredAt) >= pending.expiresAt
            ) {
              pendingPrompts.delete(String(requestInput.requestId));
              yield* cancelPrompt(pending, answeredAt);
              return yield* protocolError(
                `Prime extension request ${requestInput.requestId} has expired`,
              );
            }
            const response = primeUiResponse(pending, requestInput.decision, requestInput.answers);
            yield* connection.send({
              type: "extension_ui_response",
              id: pending.nativeRequestId,
              ...response,
            });
            pendingPrompts.delete(String(requestInput.requestId));
            if (pending.expirationFiber !== null) yield* Fiber.interrupt(pending.expirationFiber);
            if (pending.method === "confirm" && requestInput.decision === "acceptForSession") {
              sessionApprovals.add(pending.approvalKey);
            }
            const resolvedAt = yield* DateTime.now;
            pending.runtimeRequest = {
              ...pending.runtimeRequest,
              status: "resolved",
              ...(requestInput.decision === undefined ? {} : { decision: requestInput.decision }),
              resolvedAt,
            };
            yield* emit({
              type: "runtime_request.updated",
              driver: PRIME_PROVIDER,
              threadId: pending.node.threadId,
              runtimeRequest: pending.runtimeRequest,
            });
            yield* emit({
              type: "node.updated",
              driver: PRIME_PROVIDER,
              node: { ...pending.node, status: "completed", completedAt: resolvedAt },
            });
            yield* emit({
              type: "turn_item.updated",
              driver: PRIME_PROVIDER,
              turnItem: {
                ...pending.turnItem,
                status: "completed",
                completedAt: resolvedAt,
                updatedAt: resolvedAt,
              },
            });
          },
          (effect, requestInput) =>
            effect.pipe(
              sessionEventPermit.withPermits(1),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver: PRIME_PROVIDER,
                    requestId: requestInput.requestId,
                    cause,
                  }),
              ),
            ),
        ),
        readThreadSnapshot: Effect.fn("PrimeAdapter.readThreadSnapshot")(
          function* (snapshotInput) {
            const state = threadState;
            const boundNativeId = state?.providerThread.nativeThreadRef?.nativeId;
            const wantedNativeId = snapshotInput.providerThread.nativeThreadRef?.nativeId;
            if (state === null || wantedNativeId == null || boundNativeId !== wantedNativeId) {
              return yield* protocolError(
                "Prime snapshot requested for a thread this session does not host",
              );
            }
            // get_messages is Prime's active-branch view. get_entries returns the
            // whole session tree, including abandoned branches after /tree or
            // fork, which would leak discarded conversation into handoffs.
            const messagesData = yield* request({ type: "get_messages" });
            const activeMessages = recordField(messagesData, "messages");
            const threadId = state.providerThread.appThreadId ?? input.threadId;
            const messages = (Array.isArray(activeMessages) ? activeMessages : []).flatMap(
              (message, index) => {
                const role = recordString(message, "role");
                if (role !== "user" && role !== "assistant") return [];
                const text = contentText(recordField(message, "content"));
                if (text.length === 0) return [];
                const timestamp = recordNumber(message, "timestamp");
                const at = Option.getOrElse(
                  DateTime.make(timestamp ?? Number.NaN),
                  () => state.providerThread.createdAt,
                );
                return [
                  {
                    id: idAllocator.derive.messageFromProviderItem({
                      driver: PRIME_PROVIDER,
                      nativeItemId: `${wantedNativeId}:snapshot-message:${index}`,
                    }),
                    threadId,
                    runId: null,
                    nodeId: null,
                    role: role as "user" | "assistant",
                    text,
                    attachments: [],
                    streaming: false,
                    createdBy: role === "user" ? ("user" as const) : ("agent" as const),
                    creationSource: "provider" as const,
                    createdAt: at,
                    updatedAt: at,
                  },
                ];
              },
            );
            return {
              providerThread: state.providerThread,
              messages,
              runtimeRequests: [],
            };
          },
          (effect, snapshotInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                    driver: PRIME_PROVIDER,
                    providerThreadId: snapshotInput.providerThread.id,
                    cause,
                  }),
              ),
            ),
        ),
        rollbackThread: Effect.fn("PrimeAdapter.rollbackThread")(
          function* (rollbackInput) {
            // A fresh runtime (restart or idle release) must load the persisted session before
            // forking. Unpublished: the rollback service persists the returned snapshot.
            if (
              threadState === null &&
              rollbackInput.providerThread.nativeThreadRef?.nativeId != null
            ) {
              yield* registerThread(
                {
                  threadId: rollbackInput.providerThread.appThreadId ?? input.threadId,
                  modelSelection: input.modelSelection,
                  runtimePolicy: input.runtimePolicy,
                  existingProviderThread: rollbackInput.providerThread,
                },
                false,
              );
            }
            const state = threadState;
            if (state === null) {
              return yield* protocolError("Prime session has no registered thread");
            }
            if (state.providerThread.id !== rollbackInput.providerThread.id) {
              return yield* protocolError(
                "Prime rollback requested for a thread this session does not host",
              );
            }
            if (state.activeTurn !== null) {
              return yield* protocolError("Cannot roll back while a Prime turn is active");
            }
            if (pendingWake !== null) {
              return yield* protocolError("Cannot roll back while native Prime work awaits a turn");
            }
            const discarded = primeDiscardedHistory(
              rollbackInput.providerThreadTurns,
              rollbackBoundaryOrdinal(rollbackInput.target),
            );
            if (discarded.type === "unknown") {
              return yield* protocolError(
                "Prime rollback crosses a turn with no recorded session entries",
              );
            }
            if (discarded.type === "stranded") {
              return yield* new PrimeRollbackBoundaryError({
                operation: "rollback",
                turnOrdinal: discarded.ordinal,
                lead: discarded.lead,
              });
            }
            if (discarded.type === "none") {
              return primeThreadSnapshot(state.providerThread);
            }
            return yield* Effect.acquireUseRelease(
              sessionEventPermit.withPermits(1)(
                Effect.gen(function* () {
                  if (
                    rollbackBarrier !== null ||
                    threadState !== state ||
                    state.activeTurn !== null ||
                    pendingWake !== null ||
                    closed ||
                    stopRequested
                  )
                    return yield* protocolError(
                      "Prime rollback ownership changed before its fork could start",
                    );
                  const barrier = yield* Deferred.make<
                    void,
                    ProviderAdapter.ProviderAdapterProtocolError
                  >();
                  rollbackBarrier = barrier;
                  return barrier;
                }),
              ),
              (barrier) =>
                Effect.gen(function* () {
                  const forkMessages = primeForkMessages(
                    yield* request({ type: "get_fork_messages" }),
                  );
                  if (forkMessages === undefined)
                    return yield* protocolError("Prime returned malformed fork messages");
                  const boundary = primeForkBoundary({
                    messages: forkMessages,
                    turns: rollbackInput.providerThreadTurns,
                    boundaryOrdinal: rollbackBoundaryOrdinal(rollbackInput.target),
                    skipUnmatched: false,
                  });
                  if (boundary.type === "error") return yield* protocolError(boundary.message);
                  if (boundary.type === "stranded")
                    return yield* new PrimeRollbackBoundaryError({
                      operation: "rollback",
                      turnOrdinal: boundary.ordinal,
                      lead: boundary.lead,
                    });
                  if (boundary.type === "keep_all")
                    return yield* protocolError(
                      "Prime session has none of the rolled-back turns' entries",
                    );
                  const forkData = yield* lifecycleRequest({
                    type: "fork",
                    entryId: boundary.entryId,
                  });
                  if (recordField(forkData, "cancelled") === true)
                    return yield* protocolError("A Prime extension cancelled the session fork");
                  const forkState = yield* request({ type: "get_state" }).pipe(
                    Effect.onError(() =>
                      Effect.sync(() => {
                        threadState = null;
                      }),
                    ),
                  );
                  const forkSessionFile = recordString(forkState, "sessionFile");
                  if (forkSessionFile === undefined) {
                    threadState = null;
                    return yield* protocolError(
                      "Prime fork did not return a persisted session file",
                    );
                  }
                  // RPC responses bypass the pump. Drain preceding native events
                  // before deciding whether this fork can replace their binding.
                  const queued = yield* Queue.offer(connection.events, {
                    type: "t3.rollback_barrier",
                    barrier,
                  });
                  if (!queued)
                    return yield* protocolError("Prime transport closed during rollback");
                  yield* Deferred.await(barrier);
                  return yield* sessionEventPermit.withPermits(1)(
                    Effect.gen(function* () {
                      if (pendingWake !== null) {
                        yield* stopPendingWake(pendingWake);
                        return yield* protocolError(
                          "Native Prime work started while rollback was changing the session",
                        );
                      }
                      if (
                        threadState !== state ||
                        state.activeTurn !== null ||
                        closed ||
                        stopRequested
                      )
                        return yield* protocolError(
                          "Prime rollback ownership changed during its fork",
                        );
                      lastNativeThreadId = forkSessionFile;
                      loseRlmChildren();
                      appliedModel = null;
                      appliedThinking = null;
                      requestedSessionName = null;
                      yield* updateProviderThread(state, {
                        nativeThreadRef: providerRef(forkSessionFile),
                        nativeConversationHeadRef: null,
                      });
                      rollbackBarrier = null;
                      return primeThreadSnapshot(state.providerThread);
                    }),
                  );
                }).pipe(Effect.onInterrupt(() => connection.terminate)),
              (barrier) =>
                Effect.sync(() => {
                  if (rollbackBarrier === barrier) rollbackBarrier = null;
                }),
            );
          },
          (effect, rollbackInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRollbackThreadError({
                    driver: PRIME_PROVIDER,
                    providerThreadId: rollbackInput.providerThread.id,
                    checkpointId: rollbackInput.target.checkpointId,
                    cause,
                  }),
              ),
            ),
        ),
        forkThread: Effect.fn("PrimeAdapter.forkThread")(
          function* (forkInput) {
            if (threadState?.activeTurn != null) {
              return yield* protocolError("Cannot fork while a Prime turn is active");
            }
            const source = forkInput.sourceProviderThread;
            const sourceFile = source.nativeThreadRef?.nativeId;
            if (sourceFile == null)
              return yield* protocolError("Prime fork source has no session file");
            const sourceTurns = (forkInput.sourceProviderTurns ?? []).filter(
              (turn) => turn.providerThreadId === source.id,
            );
            const target = sourceTurns.find((turn) => turn.id === forkInput.providerTurnId);
            if (forkInput.providerTurnId !== undefined && target === undefined) {
              return yield* protocolError("Prime fork target turn is missing");
            }
            const discarded =
              target === undefined ? undefined : primeDiscardedHistory(sourceTurns, target.ordinal);
            if (discarded?.type === "unknown") {
              return yield* protocolError(
                "Prime fork source has a turn with no recorded session entries",
              );
            }
            if (discarded?.type === "stranded") {
              return yield* new PrimeRollbackBoundaryError({
                operation: "fork",
                turnOrdinal: discarded.ordinal,
                lead: discarded.lead,
              });
            }
            // The source's projection still lists turns a rollback discarded.
            const forkBoundary = Effect.fn("PrimeAdapter.forkBoundary")(function* (
              messages: ReadonlyArray<PrimeForkMessage>,
              ordinal: number,
            ) {
              const boundary = primeForkBoundary({
                messages,
                turns: sourceTurns,
                boundaryOrdinal: ordinal,
                skipUnmatched: true,
              });
              if (boundary.type === "error") return yield* protocolError(boundary.message);
              if (boundary.type === "stranded") {
                return yield* new PrimeRollbackBoundaryError({
                  operation: "fork",
                  turnOrdinal: boundary.ordinal,
                  lead: boundary.lead,
                });
              }
              return boundary;
            });
            // `--fork` writes the session copy before any RPC can be asked (forkFrom), and core
            // forks on the target thread's runtime, so the source's Prime process may not exist.
            // Reading the source file read-only, as Prime will, refuses an unsupported cut before
            // anything is copied.
            if (target !== undefined) {
              const reader = primeSessionForkReader();
              const read = yield* fileSystem.stream(sourceFile).pipe(
                Stream.decodeText,
                Stream.splitLines,
                Stream.runForEach((line) => Effect.sync(() => reader.line(line))),
                Effect.result,
              );
              if (read._tag === "Failure") {
                return yield* protocolError(
                  `Prime could not read the fork source session: ${read.failure.message}. The source thread is unchanged`,
                );
              }
              const sourceMessages = reader.result();
              // Failing open keeps a future Prime session format from blocking
              // every historical fork. The check on the copy below still
              // guarantees the cut; the cost is a rare unregistered copy.
              if (sourceMessages.type === "untrusted") {
                yield* Effect.logWarning(
                  `Prime could not check the fork source session before copying it (${sourceMessages.reason}); the copy's fork messages decide the cut.`,
                );
              } else {
                yield* forkBoundary(sourceMessages.messages, target.ordinal);
              }
            }
            // The copy is what Prime cuts, so it decides again if the source changed after the
            // read above.
            const nativeId = yield* forkSessionIntoCwd(
              sourceFile,
              target === undefined
                ? undefined
                : (messages) => forkBoundary(messages, target.ordinal),
            );
            const now = yield* DateTime.now;
            return yield* registerThread(
              {
                threadId: forkInput.targetThreadId,
                modelSelection: forkInput.modelSelection ?? input.modelSelection,
                runtimePolicy: forkInput.runtimePolicy ?? input.runtimePolicy,
                existingProviderThread: {
                  ...source,
                  id: idAllocator.derive.providerThread({
                    driver: PRIME_PROVIDER,
                    nativeThreadId: nativeId,
                  }),
                  appThreadId: forkInput.targetThreadId,
                  providerSessionId: input.providerSessionId,
                  providerInstanceId: options.instanceId,
                  ownerNodeId: forkInput.ownerNodeId ?? null,
                  nativeThreadRef: providerRef(nativeId),
                  nativeConversationHeadRef: null,
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  pendingBackgroundTasks: [],
                  forkedFrom: {
                    providerThreadId: source.id,
                    ...(forkInput.providerTurnId === undefined
                      ? {}
                      : { providerTurnId: forkInput.providerTurnId }),
                  },
                  createdAt: now,
                  updatedAt: now,
                },
              },
              false,
            );
          },
          (effect, forkInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterForkThreadError({
                    driver: PRIME_PROVIDER,
                    providerThreadId: forkInput.sourceProviderThread.id,
                    cause,
                  }),
              ),
            ),
        ),
      };
      return runtime;
    }),
  });
});

const decodeSessionHeader = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

function rollbackBoundaryOrdinal(
  target:
    | { readonly type: "thread_start" }
    | { readonly type: "provider_turn"; readonly providerTurn: OrchestrationV2ProviderTurn },
): number {
  return target.type === "thread_start" ? 0 : target.providerTurn.ordinal;
}

function primeSubagentOutput(result: unknown): string {
  const stopReason = recordString(result, "stopReason");
  const failed =
    (recordNumber(result, "exitCode") ?? 0) !== 0 ||
    stopReason === "error" ||
    stopReason === "aborted";
  if (failed) {
    const failure = recordString(result, "errorMessage") || recordString(result, "stderr");
    if (failure !== undefined && failure.length > 0) return failure;
  }
  const messages = recordField(result, "messages");
  if (!Array.isArray(messages)) return "";
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (recordString(message, "role") !== "assistant") continue;
    const text = contentText(recordField(message, "content"));
    if (text.length > 0) return text;
  }
  return "";
}

function primeExtensionDisplayName(extensionPath: string | undefined): string {
  if (extensionPath === undefined) return "Prime extension";
  const segments = extensionPath.replace(/\\/g, "/").split("/").filter(Boolean);
  const fileName = segments.at(-1)?.replace(/\.[^.]+$/, "") ?? "";
  // Prime loads a directory extension from its index file; the folder names it.
  const name = fileName === "index" ? (segments.at(-2) ?? fileName) : fileName;
  return name.length === 0 ? "Prime extension" : name;
}

function primeThreadSnapshot(
  providerThread: OrchestrationV2ProviderThread,
): ProviderAdapter.ProviderAdapterThreadSnapshot {
  return { providerThread, messages: [], runtimeRequests: [] };
}

function primeQuestion(
  questionId: string,
  method: "select" | "input" | "editor",
  title: string,
  event: PrimeRpcRecord,
): OrchestrationV2UserInputQuestion {
  const options =
    method === "select" && Array.isArray(event["options"])
      ? event["options"]
          .filter((option): option is string => typeof option === "string")
          .map((option) => ({
            label: option || "Empty value",
            description: option || "Empty value",
            value: option,
          }))
      : method === "editor"
        ? []
        : [
            {
              label: "Submit empty value",
              description: "Send an empty string to the extension.",
              value: "",
            },
          ];
  // Select and editor dialogs carry only a title, so show it once, as the question.
  // Extensions may send blank text, which is not a valid question.
  const detail = [recordString(event, "message"), recordString(event, "placeholder")].find(
    (text) => text !== undefined && text.trim().length > 0,
  );
  const questionTitle = title.trim() ? title : "Question";
  return {
    id: questionId,
    header: detail === undefined ? "Question" : questionTitle,
    question: detail ?? questionTitle,
    ...(method === "editor" ? { initialAnswer: recordString(event, "prefill") ?? "" } : {}),
    options,
  };
}

function primeUiResponse(
  pending: PendingPrimePrompt,
  decision: ProviderApprovalDecision | undefined,
  answers: Record<string, unknown> | undefined,
): PrimeRpcRecord {
  if (pending.method === "confirm") {
    if (decision === "accept" || decision === "acceptForSession") return { confirmed: true };
    if (decision === "decline") return { confirmed: false };
    return { cancelled: true };
  }
  const answer = answers?.[pending.questionId];
  // An empty string is a valid dialog value per the RPC spec (the extension
  // receives ""), distinct from cancelling (the extension receives undefined).
  if (typeof answer === "string") return { value: answer };
  return { cancelled: true };
}

export type PrimeAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost;

export const PrimeAdapterV2Driver: ProviderAdapterDriver<PrimeSettings, PrimeAdapterV2DriverEnv> = {
  create: Effect.fn("PrimeAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<PrimeSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      return yield* makePrimeAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        continuationRequests,
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: PRIME_DRIVER_KIND,
              instanceId: input.instanceId,
              detail: "Failed to create Prime adapter.",
              cause,
            }),
        ),
      ),
  ),
};
