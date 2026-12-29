// oxlint-disable-next-line effecttsgo/node-builtin-import -- random ids for the commands a press dispatches.
import * as NodeCrypto from "node:crypto";

import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import {
  WEB_PUSH_ACTION_HEADER,
  WEB_PUSH_ACTION_PATH,
  WebPushActionRequest,
} from "@t3tools/contracts/webPush";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Schema from "effect/Schema";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { requiredScopesForRpcCall } from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import {
  APPROVAL_DECISIONS,
  offersApproval,
  readPendingRequest,
  takesTypedAnswer,
} from "./notificationContent.ts";

const decodeAction = Schema.decodeUnknownEffect(WebPushActionRequest);

// What the composer reads as a turn in progress, and so steers or queues behind.
const RUNNING = new Set(["preparing", "queued", "starting", "running", "waiting"]);

const isRunning = (shell: OrchestrationV2ThreadShell) =>
  RUNNING.has(shell.activityRunStatus ?? shell.status);

/**
 * The command the web app would dispatch for this press, or null when the thread or request
 * it was about is no longer there to take it.
 */
const commandFor = Effect.fn("WebPush.notificationCommand")(function* (
  input: WebPushActionRequest,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const commandId = CommandId.make(`notification:${NodeCrypto.randomUUID()}`);
  const { threadId } = input;

  if (input.requestId !== undefined) {
    // Only the request this notification named: a newer one is never answered by an old press.
    const pending = yield* readPendingRequest(threads, threadId, input.requestId);
    if (pending === null) return null;
    const { request, item } = pending;
    const respond = {
      type: "runtime-request.respond",
      commandId,
      threadId,
      requestId: input.requestId,
    } as const;
    if (input.action === "reply") {
      if (
        request.kind !== "user_input" ||
        item?.type !== "user_input_request" ||
        !takesTypedAnswer(item.questions)
      ) {
        return null;
      }
      return { ...respond, answers: { [item.questions[0]!.id]: input.text } };
    }
    const options = item?.type === "approval_request" ? item.options : undefined;
    if (!offersApproval(request, options, input.action)) return null;
    return { ...respond, decision: APPROVAL_DECISIONS[input.action] };
  }

  if (input.action !== "reply") return null;
  const shell = yield* threads.getThreadShell(threadId);
  if (shell === null || shell.archivedAt !== null || shell.deletedAt !== null) return null;
  const mode = isRunning(shell) ? (input.followUpBehavior ?? "steer") : "auto";
  return {
    type: "message.dispatch",
    commandId,
    createdBy: "user",
    creationSource: "web",
    threadId,
    messageId: MessageId.make(NodeCrypto.randomUUID()),
    text: input.text,
    attachments: [],
    ...(mode === "queue"
      ? { dispatchMode: { type: "queue_after_active" } }
      : { dispatchMode: { type: "start_immediately" }, deliveryIntent: mode }),
  } satisfies OrchestrationV2Command;
});

/** Runs one press for a session, through the same intake as the web app's commands. */
const runNotificationAction = Effect.fn("WebPush.runNotificationAction")(function* (
  input: WebPushActionRequest,
  scopes: ReadonlyArray<AuthEnvironmentScope>,
) {
  const command = yield* commandFor(input);
  if (command === null) return "gone" as const;
  const allowed = requiredScopesForRpcCall(
    ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    command,
  ).every((scope) => scopes.includes(scope));
  if (!allowed) return "forbidden" as const;
  const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
  const intakeContext = yield* Effect.context<
    | ThreadManagement.ThreadManagementService
    | FileSystem.FileSystem
    | ServerConfig.ServerConfig
    | DocumentText.DocumentText
  >();
  yield* startup.enqueueCommand(
    ThreadMessageIntake.dispatchCommand(
      ThreadManagement.withCreationProvenance(command, {
        createdBy: "user",
        creationSource: "web",
      }),
      { managesProviders: scopes.includes(AuthProvidersManageScope) },
    ).pipe(Effect.provide(intakeContext)),
  );
  return "done" as const;
});

const respond = (status: number) =>
  HttpServerResponse.empty({ status, headers: { "cache-control": "no-store" } });

export const routeLayer = HttpRouter.add(
  "POST",
  WEB_PUSH_ACTION_PATH,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // Another site cannot add a header of its own without a CORS preflight that fails.
    if (request.headers[WEB_PUSH_ACTION_HEADER] !== "1") return respond(403);
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    // Refuses revoked and expired sessions, and cookies sent from another origin.
    const session = yield* serverAuth
      .authenticateHttpRequest(request)
      .pipe(
        Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, () => Effect.succeed(null)),
      );
    if (session === null) return respond(401);
    if (!session.scopes.includes(AuthOrchestrationOperateScope)) return respond(403);
    const input = yield* request.json.pipe(Effect.flatMap(decodeAction), Effect.option);
    if (input._tag === "None") return respond(400);
    // A cause can quote the command, and a command holds what the user typed.
    return yield* runNotificationAction(input.value, session.scopes).pipe(
      Effect.map((result) => respond(result === "done" ? 200 : result === "gone" ? 409 : 403)),
      Effect.catchCause(() =>
        Effect.logWarning("a notification action was refused", {
          action: input.value.action,
          threadId: input.value.threadId,
        }).pipe(Effect.as(respond(409))),
      ),
    );
  }),
);
