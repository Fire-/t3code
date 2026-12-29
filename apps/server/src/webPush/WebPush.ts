import {
  AuthSessionId,
  type ProjectId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { notificationScopeIncludes } from "@t3tools/contracts/settings";
import type { ThreadSymbol } from "@t3tools/contracts/threadSymbol";
import {
  type WebPushArt,
  WebPushPayload,
  type WebPushPublicKey,
  type WebPushQuickActions,
  WebPushStateError,
  type WebPushSubscription,
  WebPushSubscriptionError,
  WebPushSyncClientInput,
  type WebPushSyncClientResult,
} from "@t3tools/contracts/webPush";
import { projectThreadAwarenessV2, subagentUserWait } from "@t3tools/shared/agentAwareness";
import { notificationArt } from "@t3tools/shared/notificationArt";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpWebhookTransport from "../mcp/McpWebhookTransport.ts";
import { makeForegroundWorkTracker } from "../orchestration-v2/foregroundWork.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  type AgentAwarenessSource,
  findTopLevelThread,
  makeAgentAwarenessPublishWorker,
  shouldPublishAgentAwarenessEvent,
  snoozedCompletion,
} from "../relay/AgentAwarenessRelay.ts";
import { forkParked } from "../serverActivation.ts";
import {
  type AlertContent,
  type AlertContentSource,
  type AlertKind,
  readAlertContent,
} from "./notificationContent.ts";
import { cutPreview, notificationPreview, PREVIEW_CHARS } from "./notificationPreview.ts";
import {
  encryptWebPush,
  generateP256PrivateKey,
  isP256PublicKey,
  p256PublicKey,
  sha256Base64Url,
  vapidAuthorization,
} from "./webPushCrypto.ts";

const CLIENTS_SECRET = "web-push-clients";
const VAPID_KEY_SECRET = "web-push-vapid-key";
const VAPID_SUBJECT = "https://t3.codes";
// A phone that was off longer than this has the thread list to catch up from.
const MESSAGE_TTL_SECONDS = 12 * 60 * 60;
// A run can end moments before its continuation or automatic retry starts.
const RESULT_CONFIRMATION_MS = 5_000;
// Long enough for a window showing the thread to say so, and to answer at the desk.
const WAIT_CONFIRMATION_MS = 3_000;
// The push services take about 4 KB after encryption.
const MAX_PAYLOAD_BYTES = 3_000;
const TITLE_CHARS = 80;

const StoredClient = Schema.Struct({
  ...WebPushSyncClientInput.fields,
  /** Pushes stop when this session is revoked or expires. */
  sessionId: AuthSessionId,
  /** Results from before the device subscribed are not news to it. */
  subscribedAt: Schema.Number,
  /** Hash of the last endpoint a push service rejected, so the browser is told to replace it. */
  expiredEndpoint: Schema.NullOr(Schema.String),
});
type StoredClient = typeof StoredClient.Type;
const StoredClients = Schema.fromJsonString(Schema.Array(StoredClient));
const decodeClients = Schema.decodeUnknownEffect(StoredClients);
const encodeClients = Schema.encodeEffect(StoredClients);
const encodePayload = Schema.encodeEffect(Schema.fromJsonString(WebPushPayload));

interface ThreadAlert {
  /** Names one wait or one run's result, so each alerts once. */
  readonly key: string;
  readonly kind: AlertKind;
  /** The thread the notification opens. */
  readonly threadId: ThreadId;
  /** The thread that takes a reply or an answer: a child's request belongs to the child. */
  readonly ownerThreadId: ThreadId;
  readonly requestId: RuntimeRequestId | null;
  readonly title: string;
  /** What the notification's badge and icon are drawn from, with the project's icon behind it. */
  readonly symbol: ThreadSymbol | null;
  readonly projectId: ProjectId;
  /** Following any of these threads delivers the alert. */
  readonly followIds: ReadonlyArray<ThreadId>;
  /** When a finished or failed run ended; null for something that waits on the user now. */
  readonly endedAt: number | null;
}

/** The push service gave an answer that another attempt cannot change. */
class WebPushRejected extends Schema.TaggedError<WebPushRejected>()("WebPushRejected", {
  status: Schema.Number,
}) {
  override get message(): string {
    return `The push service answered ${this.status}.`;
  }
}

/** Has no cause: the HTTP client's errors name the endpoint, which is a secret. */
class WebPushUnavailable extends Schema.TaggedError<WebPushUnavailable>()("WebPushUnavailable", {
  status: Schema.NullOr(Schema.Number),
}) {
  override get message(): string {
    return "The push service could not take the message.";
  }
}

export class WebPush extends Context.Service<
  WebPush,
  {
    /** The application server key browsers subscribe with. */
    readonly publicKey: Effect.Effect<WebPushPublicKey, WebPushStateError>;
    readonly syncClient: (
      input: WebPushSyncClientInput,
      sessionId: AuthSessionId,
    ) => Effect.Effect<WebPushSyncClientResult, WebPushStateError | WebPushSubscriptionError>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Resolves once queued threads are read and their pushes are answered. */
    readonly drain: Effect.Effect<void>;
  }
>()("t3/webPush/WebPush") {}

/**
 * `allowedHosts` may be private, for tests; the server allows none.
 * @public
 */
export const makeWithSource = Effect.fn("WebPush.makeWithSource")(function* (input: {
  readonly threads: AgentAwarenessSource["threads"] & AlertContentSource;
  readonly projects: Pick<ProjectService.ProjectService["Service"], "getById">;
  readonly isThreadWatched: BackgroundPolicy.BackgroundPolicy["Service"]["isThreadWatched"];
  readonly allowedHosts: ReadonlyArray<string>;
}) {
  const { threads, projects } = input;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const sessions = yield* SessionStore.SessionStore;
  const random = yield* SecureRandom.SecureRandom;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const scope = yield* Effect.scope;
  const startedAt = (yield* DateTime.now).epochMilliseconds;
  // A subscription can name any host, so private addresses are refused, again as it connects.
  const transport = McpWebhookTransport.make(input.allowedHosts);
  const http = Context.get(yield* Layer.build(transport.layerClient), HttpClient.HttpClient);
  const deliveries = yield* FiberSet.make<void>();

  const stored = yield* secrets.get(CLIENTS_SECRET).pipe(
    Effect.flatMap((bytes) =>
      Option.isSome(bytes)
        ? decodeClients(new TextDecoder().decode(bytes.value))
        : Effect.succeed<ReadonlyArray<StoredClient>>([]),
    ),
    // The error can quote the file, which holds endpoints.
    Effect.catch(() =>
      Effect.logWarning("web push clients could not be read; devices register again").pipe(
        Effect.as<ReadonlyArray<StoredClient>>([]),
      ),
    ),
  );
  const clients = new Map(stored.map((client) => [client.clientId, client]));
  const saving = yield* Semaphore.make(1);
  const saveClients = Effect.suspend(() => encodeClients([...clients.values()])).pipe(
    Effect.flatMap((json) => secrets.set(CLIENTS_SECRET, new TextEncoder().encode(json))),
    Effect.mapError((cause) => new WebPushStateError({ operation: "save-clients", cause })),
    saving.withPermits(1),
  );

  let vapidKey: Uint8Array | undefined;
  const loadingKey = yield* Semaphore.make(1);
  const loadKey = Effect.gen(function* () {
    if (vapidKey !== undefined) return vapidKey;
    const existing = yield* secrets
      .get(VAPID_KEY_SECRET)
      .pipe(Effect.mapError((cause) => new WebPushStateError({ operation: "read-key", cause })));
    if (Option.isSome(existing)) {
      vapidKey = existing.value;
      return existing.value;
    }
    const created = generateP256PrivateKey();
    yield* secrets
      .create(VAPID_KEY_SECRET, created)
      .pipe(Effect.mapError((cause) => new WebPushStateError({ operation: "create-key", cause })));
    vapidKey = created;
    return created;
  }).pipe(loadingKey.withPermits(1));

  const publicKey: WebPush["Service"]["publicKey"] = loadKey.pipe(
    Effect.map((key) => ({ publicKey: Buffer.from(p256PublicKey(key)).toString("base64url") })),
    Effect.withSpan("WebPush.publicKey"),
  );

  const checkSubscription = Effect.fnUntraced(function* (subscription: WebPushSubscription) {
    const url = URL.canParse(subscription.endpoint) ? new URL(subscription.endpoint) : null;
    if (
      url === null ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && transport.allowsPlaintext(url)))
    ) {
      return yield* new WebPushSubscriptionError({ field: "endpoint" });
    }
    if (!isP256PublicKey(Buffer.from(subscription.p256dh, "base64url"))) {
      return yield* new WebPushSubscriptionError({ field: "p256dh" });
    }
    if (Buffer.from(subscription.auth, "base64url").length !== 16) {
      return yield* new WebPushSubscriptionError({ field: "auth" });
    }
  });

  const syncClient: WebPush["Service"]["syncClient"] = Effect.fn("WebPush.syncClient")(
    function* (client, sessionId) {
      if (client.subscription !== null) yield* checkSubscription(client.subscription);
      const now = (yield* DateTime.now).epochMilliseconds;
      const previous = clients.get(client.clientId);
      const endpoint = client.subscription?.endpoint;
      const expired =
        endpoint !== undefined && sha256Base64Url(endpoint) === previous?.expiredEndpoint;
      // A browser that lost its client id keeps its subscription, and must not get two pushes.
      for (const other of clients.values()) {
        if (endpoint !== undefined && other.subscription?.endpoint === endpoint) {
          clients.delete(other.clientId);
        }
      }
      clients.set(client.clientId, {
        ...client,
        subscription: expired ? null : client.subscription,
        sessionId,
        subscribedAt:
          previous !== undefined && previous.subscription?.endpoint === endpoint
            ? previous.subscribedAt
            : now,
        expiredEndpoint: expired ? previous.expiredEndpoint : null,
      });
      // Back to the defaults with nowhere to push: nothing is left to remember.
      if (
        client.subscription === null &&
        client.scope === "all" &&
        client.followedThreadIds.length === 0
      ) {
        clients.delete(client.clientId);
      }
      yield* saveClients;
      if (expired) return { status: "expired" };
      return { status: client.subscription === null ? "unsubscribed" : "subscribed" };
    },
  );

  const dropSubscription = Effect.fnUntraced(function* (clientId: string, endpoint: string) {
    const client = clients.get(clientId);
    if (client?.subscription?.endpoint !== endpoint) return;
    clients.set(clientId, {
      ...client,
      subscription: null,
      expiredEndpoint: sha256Base64Url(endpoint),
    });
    yield* saveClients;
  });

  const post = Effect.fn("WebPush.post")(
    function* (subscription: WebPushSubscription, payload: WebPushPayload) {
      const privateKey = yield* loadKey;
      const url = new URL(subscription.endpoint);
      const expiresAt = DateTime.add(yield* DateTime.now, { hours: 12 });
      const body = encryptWebPush({
        payload: new TextEncoder().encode(yield* encodePayload(payload)),
        receiverPublicKey: Buffer.from(subscription.p256dh, "base64url"),
        authSecret: Buffer.from(subscription.auth, "base64url"),
        salt: yield* random.randomBytes(16),
        senderPrivateKey: generateP256PrivateKey(),
      });
      const request = HttpClientRequest.post(url, {
        headers: {
          authorization: vapidAuthorization({
            privateKey,
            audience: url.origin,
            subject: VAPID_SUBJECT,
            expiresAtSeconds: Math.floor(expiresAt.epochMilliseconds / 1_000),
          }),
          "content-encoding": "aes128gcm",
          ttl: String(MESSAGE_TTL_SECONDS),
          urgency: "high",
          // An offline device then gets only the newest message for each thread.
          topic: sha256Base64Url(payload.tag).slice(0, 32),
        },
      }).pipe(HttpClientRequest.bodyUint8Array(body, "application/octet-stream"));
      const { status } = yield* transport.check(url).pipe(
        // Its span would record the host of a push service it could not resolve.
        Effect.withTracerEnabled(false),
        Effect.andThen(http.execute(request)),
        Effect.timeout("10 seconds"),
        // oxlint-disable-next-line t3code/require-error-cause -- the cause names the endpoint, and spans export failures.
        Effect.mapError(() => new WebPushUnavailable({ status: null })),
      );
      if (status >= 200 && status < 300) return;
      if (status === 429 || status >= 500) return yield* new WebPushUnavailable({ status });
      return yield* new WebPushRejected({ status });
    },
    Effect.scoped,
    // Traces record request URLs, and a push service has no use for this server's trace ids.
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  );

  const quickActions = (
    client: StoredClient,
    alert: ThreadAlert,
    content: AlertContent,
  ): WebPushQuickActions | undefined => {
    const labels = client.actionLabels;
    if (labels === undefined || content.buttons.length === 0) return undefined;
    const replies = content.buttons.includes("reply");
    return {
      threadId: alert.ownerThreadId,
      ...(alert.requestId === null ? {} : { requestId: alert.requestId }),
      ...(replies ? { notSent: labels.notSent } : {}),
      ...(replies && client.followUpBehavior !== undefined
        ? { followUpBehavior: client.followUpBehavior }
        : {}),
      actions: content.buttons.map((action) =>
        action === "reply"
          ? {
              action,
              title: labels.reply,
              type: "text",
              placeholder: labels.replyPlaceholder,
              done: labels.sent,
            }
          : {
              action,
              title: labels[action],
              done: action === "approve" ? labels.approved : labels.denied,
            },
      ),
    };
  };

  const payloadBytes = (payload: WebPushPayload) =>
    encodePayload(payload).pipe(Effect.map((json) => new TextEncoder().encode(json).byteLength));

  /** Shortens the preview, then drops the icon outline, until the payload fits a push. */
  const payloadFor = Effect.fnUntraced(function* (
    client: StoredClient,
    alert: ThreadAlert,
    art: WebPushArt,
    content: AlertContent,
  ) {
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const path = `/${encodeURIComponent(environmentId)}/${encodeURIComponent(alert.threadId)}`;
    const quick = quickActions(client, alert, content);
    const label = client.labels[alert.kind];
    const plainBody = alert.title.slice(0, 200);
    const build = (limit: number, drawn: WebPushArt): WebPushPayload => {
      const preview =
        client.messagePreview === true && content.text !== null
          ? notificationPreview(alert.kind, content.text, limit)
          : "";
      return {
        // The thread's name moves to the title line when the body is taken.
        title: preview === "" ? label : `${label} · ${cutPreview(alert.title, TITLE_CHARS)}`,
        body: preview === "" ? plainBody : preview,
        tag: path,
        path,
        art: drawn,
        ...(quick === undefined ? {} : { quick }),
      };
    };
    let limit = PREVIEW_CHARS;
    let payload = build(limit, art);
    while (limit > 40 && (yield* payloadBytes(payload)) > MAX_PAYLOAD_BYTES) {
      limit = Math.floor(limit * 0.8);
      payload = build(limit, art);
    }
    if ((yield* payloadBytes(payload)) <= MAX_PAYLOAD_BYTES) return payload;
    const { outline: _outline, dots: _dots, ...undrawn } = art;
    return build(limit, undrawn);
  });

  const deliver = Effect.fn("WebPush.deliver")(function* (
    client: StoredClient,
    subscription: WebPushSubscription,
    alert: ThreadAlert,
    art: WebPushArt,
    content: AlertContent,
  ) {
    // A signed-out or removed device must not keep receiving thread titles.
    const active = yield* sessions.verifyActive(client.sessionId).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!active) return;
    yield* post(subscription, yield* payloadFor(client, alert, art, content)).pipe(
      Effect.retry({
        while: (error) => error._tag === "WebPushUnavailable",
        times: 2,
        schedule: Schedule.exponential("2 seconds"),
      }),
      Effect.catchTags({
        WebPushRejected: ({ status }) =>
          status === 404 || status === 410
            ? dropSubscription(client.clientId, subscription.endpoint)
            : Effect.logWarning("a push service refused a notification", { status }),
        WebPushUnavailable: ({ status }) =>
          Effect.logWarning("a push service could not take a notification", { status }),
      }),
    );
  });

  const wants = (client: StoredClient, alert: ThreadAlert) =>
    !(client.onlyWhenNeeded && alert.kind === "completed") &&
    (alert.endedAt === null || alert.endedAt > Math.max(startedAt, client.subscribedAt)) &&
    notificationScopeIncludes(
      client.scope,
      new Set<string>(client.followedThreadIds),
      alert.followIds,
    );

  const readThread = (threadId: ThreadId) =>
    threads
      .getAgentAwarenessSnapshot(threadId)
      .pipe(Effect.map((snapshot) => snapshot.threads[0] ?? null));

  const alertFor = Effect.fnUntraced(function* (
    thread: AgentAwarenessThread,
  ): Effect.fn.Return<ThreadAlert | null, Effect.Error<ReturnType<typeof readThread>>> {
    const wait = subagentUserWait(thread);
    if (wait !== null) {
      // A child's request reaches the user through the thread they started.
      const parent = yield* findTopLevelThread(thread, readThread);
      if (parent === null || parent.archivedAt !== null) return null;
      return {
        key: `wait:${wait.id}`,
        kind: wait.waitsForInput ? "input" : "approval",
        threadId: parent.id,
        ownerThreadId: thread.id,
        // A background task's wait has no request to answer.
        requestId:
          thread.pendingRuntimeRequest?.id === wait.id ? thread.pendingRuntimeRequest.id : null,
        title: parent.title,
        symbol: parent.symbol ?? null,
        projectId: parent.projectId,
        followIds: [parent.id],
        endedAt: null,
      };
    }
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const state = projectThreadAwarenessV2({ environmentId, project: { title: "" }, thread });
    if (state === null) return null;
    const { parentThreadId, sideChat } = thread.lineage;
    const target = {
      threadId: thread.id,
      ownerThreadId: thread.id,
      requestId: null,
      title: thread.title,
      symbol: thread.symbol ?? null,
      projectId: thread.projectId,
      followIds:
        sideChat === true && parentThreadId !== null ? [thread.id, parentThreadId] : [thread.id],
    };
    switch (state.phase) {
      case "waiting_for_approval":
      case "waiting_for_input":
        return {
          ...target,
          key: `wait:${thread.pendingRuntimeRequest?.id ?? thread.latestRunId}`,
          requestId: thread.pendingRuntimeRequest?.id ?? null,
          kind: state.phase === "waiting_for_input" ? "input" : "approval",
          endedAt: null,
        };
      case "completed":
      case "failed":
        if (thread.latestRunCompletedAt == null || snoozedCompletion(thread, state)) return null;
        return {
          ...target,
          key: `${state.phase}:${thread.latestRunId}`,
          kind: state.phase,
          endedAt: DateTime.toEpochMillis(thread.latestRunCompletedAt),
        };
      default:
        return null;
    }
  });

  const artFor = Effect.fnUntraced(function* (alert: ThreadAlert) {
    // A project that cannot be read costs the notification its icon, never the notification.
    const project = yield* projects
      .getById(alert.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    return notificationArt({
      status: alert.kind,
      symbol: alert.symbol,
      projectIcon: Option.getOrNull(project)?.projectIcon,
    });
  });

  const announced = new Map<ThreadId, string>();
  const confirming = new Map<ThreadId, { readonly key: string; readonly dueAt: number }>();
  let enqueue: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;

  const processThread = Effect.fn("WebPush.processThread")(
    function* (threadId: ThreadId) {
      const thread = yield* readThread(threadId);
      if (thread === null || thread.archivedAt !== null) {
        announced.delete(threadId);
        confirming.delete(threadId);
        return;
      }
      // A shell carries this while a failed run waits for its automatic retry. If that retry is
      // cancelled the same run reads as failed again, and whoever cancelled it needs no push.
      if ("autoRetry" in thread && thread.autoRetry != null) {
        announced.set(threadId, `failed:${thread.latestRunId}`);
      }
      const alert = yield* alertFor(thread);
      if (alert === null) {
        confirming.delete(threadId);
        return;
      }
      if (announced.get(threadId) === alert.key) return;
      const now = (yield* DateTime.now).epochMilliseconds;
      const held = confirming.get(threadId);
      if (held?.key !== alert.key) {
        const holdMs = alert.endedAt === null ? WAIT_CONFIRMATION_MS : RESULT_CONFIRMATION_MS;
        confirming.set(threadId, { key: alert.key, dueAt: now + holdMs });
        yield* Effect.sleep(holdMs).pipe(
          Effect.andThen(Effect.suspend(() => enqueue(threadId))),
          Effect.forkIn(scope),
        );
        return;
      }
      if (now < held.dueAt) return;
      confirming.delete(threadId);
      announced.set(threadId, alert.key);
      // Someone at a window showing it has seen this, so no device needs to say it.
      if (yield* input.isThreadWatched([alert.threadId, alert.ownerThreadId])) return;
      const recipients = [...clients.values()].flatMap((client) =>
        client.subscription !== null && wants(client, alert)
          ? [{ client, subscription: client.subscription }]
          : [],
      );
      if (recipients.length === 0) return;
      const art = yield* artFor(alert);
      const needsContent = recipients.some(
        ({ client }) => client.messagePreview === true || client.actionLabels !== undefined,
      );
      // An unreadable thread costs the notification its preview and buttons, never the push.
      const content = needsContent
        ? yield* readAlertContent(threads, alert).pipe(
            Effect.catch(() =>
              Effect.logWarning("web push could not read what to preview").pipe(
                Effect.as<AlertContent>({ text: null, buttons: [] }),
              ),
            ),
          )
        : { text: null, buttons: [] };
      for (const { client, subscription } of recipients) {
        yield* FiberSet.run(
          deliveries,
          deliver(client, subscription, alert, art, content).pipe(
            Effect.catchCause(() => Effect.logWarning("a push notification could not be sent")),
          ),
        );
      }
    },
    Effect.catch((error) => Effect.logWarning("web push could not read a thread", { error })),
  );

  const worker = yield* makeAgentAwarenessPublishWorker(processThread);
  enqueue = worker.enqueue;

  // Most servers have no subscribed browser, and then no event costs a thread read.
  const hasListener = () => {
    for (const client of clients.values()) {
      if (client.subscription !== null) return true;
    }
    return false;
  };

  const start: WebPush["Service"]["start"] = Effect.fn("WebPush.start")(function* () {
    const isForegroundItem = makeForegroundWorkTracker();
    yield* forkParked(
      Stream.runForEach(threads.streamReactorEvents("withTurnItems"), (event) => {
        const relevant = shouldPublishAgentAwarenessEvent(event, isForegroundItem(event));
        return relevant && hasListener() ? enqueue(event.threadId) : Effect.void;
      }),
    );
  });

  return WebPush.of({
    publicKey,
    syncClient,
    start,
    drain: worker.drain.pipe(Effect.andThen(FiberSet.awaitEmpty(deliveries))),
  });
});

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const background = yield* BackgroundPolicy.BackgroundPolicy;
  return yield* makeWithSource({
    threads,
    projects,
    isThreadWatched: background.isThreadWatched,
    allowedHosts: [],
  });
});

export const layer = Layer.effect(WebPush, make);
