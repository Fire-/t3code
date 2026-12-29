// oxlint-disable-next-line effecttsgo/node-builtin-import -- plays the browser, which needs ECDH and AES-GCM decryption.
import * as NodeCrypto from "node:crypto";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { Project, ProjectIconOverride } from "@t3tools/contracts/project";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WebPushPayload, type WebPushSyncClientInput } from "@t3tools/contracts/webPush";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as WebPush from "./WebPush.ts";

const THREAD_A = ThreadId.make("thread-a");
const THREAD_B = ThreadId.make("thread-b");
const decodePayload = Schema.decodeUnknownSync(Schema.fromJsonString(WebPushPayload));

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  const now = DateTime.makeUnsafe(0);
  return {
    id: THREAD_A,
    projectId: ProjectId.make("project"),
    title: "Fix the login form",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD_A, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "running",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

const waiting = (id: ThreadId, requestId: string) =>
  shell({
    id,
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make(requestId),
      kind: "command",
      createdAt: DateTime.makeUnsafe(0),
    },
  });

const ended = (status: "completed" | "failed", run: string, at: number) =>
  shell({
    status,
    latestRunId: RunId.make(run),
    latestRunCompletedAt: DateTime.makeUnsafe(at),
  });

/** A browser subscription, with the keys that never leave the browser. */
const makeBrowser = (origin: string, name: string) => {
  const keys = NodeCrypto.createECDH("prime256v1");
  const publicKey = keys.generateKeys();
  const auth = NodeCrypto.randomBytes(16);
  return {
    subscription: {
      endpoint: `${origin}/${name}`,
      p256dh: publicKey.toString("base64url"),
      auth: auth.toString("base64url"),
    },
    decrypt: (body: Buffer) => {
      const hkdf = (secret: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number) =>
        Buffer.from(NodeCrypto.hkdfSync("sha256", secret, salt, info, length));
      const salt = body.subarray(0, 16);
      const idLength = body[20]!;
      const sender = body.subarray(21, 21 + idLength);
      const sealed = body.subarray(21 + idLength);
      const secret = hkdf(
        keys.computeSecret(sender),
        auth,
        Buffer.concat([Buffer.from("WebPush: info\0"), publicKey, sender]),
        32,
      );
      const decipher = NodeCrypto.createDecipheriv(
        "aes-128-gcm",
        hkdf(secret, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16),
        hkdf(secret, salt, Buffer.from("Content-Encoding: nonce\0"), 12),
      );
      decipher.setAuthTag(sealed.subarray(-16));
      const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
      assert.strictEqual(plain.at(-1), 2);
      return decodePayload(plain.subarray(0, -1).toString());
    },
  };
};

const setup = Effect.fnUntraced(function* () {
  const server = yield* HttpServer.HttpServer;
  const { port } = new URL(HttpServer.formatAddress(server.address));
  const origin = `http://127.0.0.1:${port}`;
  const pushes: Array<{
    readonly device: string;
    readonly headers: Readonly<Record<string, string | undefined>>;
    readonly body: Buffer;
  }> = [];
  const statuses = new Map<string, number>();
  yield* HttpRouter.serve(
    HttpRouter.add(
      "POST",
      "*",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const device = request.url.slice(1);
        pushes.push({
          device,
          headers: request.headers,
          body: Buffer.from(yield* request.arrayBuffer),
        });
        return HttpServerResponse.empty({ status: statuses.get(device) ?? 201 });
      }),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(Layer.build);

  const layerPlatform = Layer.merge(NodeServices.layer, NodeCryptoLayer.layer);
  const services = yield* Layer.build(
    SessionStore.layer.pipe(
      Layer.provide(SqlitePersistence.layerMemory),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("environment")),
        }),
      ),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-web-push-test-" })),
      Layer.provideMerge(layerPlatform),
    ),
  );
  const secrets = Context.get(services, ServerSecretStore.ServerSecretStore);
  const sessions = Context.get(services, SessionStore.SessionStore);
  const { sessionId: session } = yield* sessions.issue({ subject: "owner" });
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>();
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const handled = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const projectIcons = new Map<string, ProjectIconOverride>();
  const boot = WebPush.makeWithSource({
    allowedHosts: ["127.0.0.1"],
    projects: {
      getById: (projectId) =>
        Effect.sync(() => {
          const projectIcon = projectIcons.get(projectId);
          return Option.fromUndefinedOr(
            projectIcon === undefined ? undefined : ({ projectIcon } as Project),
          );
        }),
    },
    threads: {
      getAgentAwarenessSnapshot: (threadId) =>
        Effect.sync(() => {
          const thread = threadId === undefined ? undefined : shells.get(threadId);
          return { threads: thread === undefined ? [] : [thread] };
        }),
      streamReactorEvents: () =>
        Stream.fromQueue(events).pipe(
          Stream.flatMap((event) =>
            Stream.concat(Stream.make(event), Stream.fromEffectDrain(Queue.offer(handled, event))),
          ),
        ),
    },
  }).pipe(Effect.provide(services));
  const push = yield* boot;
  yield* push.start();
  // Runs that end at the service's own start time read as old, so tests begin after it.
  yield* TestClock.adjust("1 second");

  /** Commits the thread's new state, then waits out the hold on finished and failed runs. */
  const update = Effect.fnUntraced(function* (thread: OrchestrationV2ThreadShell) {
    shells.set(thread.id, thread);
    yield* Queue.offer(events, {
      type: "runtime-request.updated",
      threadId: thread.id,
    } as OrchestrationV2DomainEvent);
    yield* Queue.take(handled);
    yield* push.drain;
    yield* TestClock.adjust("6 seconds");
    yield* push.drain;
  });
  const client = (
    clientId: string,
    overrides: Partial<WebPushSyncClientInput> = {},
  ): WebPushSyncClientInput => ({
    clientId,
    scope: "all",
    onlyWhenNeeded: false,
    followedThreadIds: [],
    labels: {
      completed: "Thread completed",
      failed: "Thread failed",
      approval: "Approval needed",
      input: "Input needed",
    },
    subscription: null,
    ...overrides,
  });
  return {
    origin,
    push,
    boot,
    pushes,
    statuses,
    secrets,
    sessions,
    session,
    update,
    client,
    projectIcons,
    devices: () => pushes.splice(0).map((entry) => entry.device),
  };
});

const run = <A, E>(effect: Effect.Effect<A, E, HttpServer.HttpServer | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest));

describe("WebPush", () => {
  it.effect("sends an encrypted, signed push the subscribed browser can read", () =>
    run(
      Effect.gen(function* () {
        const { origin, push, pushes, update, client, session } = yield* setup();
        const phone = makeBrowser(origin, "phone");
        yield* push.syncClient(client("phone", { subscription: phone.subscription }), session);
        yield* update(waiting(THREAD_A, "request-1"));

        assert.strictEqual(pushes.length, 1);
        const { headers, body } = pushes[0]!;
        assert.deepStrictEqual(phone.decrypt(body), {
          title: "Approval needed",
          body: "Fix the login form",
          tag: "/environment/thread-a",
          path: "/environment/thread-a",
          art: { status: "approval" },
        });
        assert.strictEqual(headers["content-encoding"], "aes128gcm");
        assert.isUndefined(headers["traceparent"]);
        const { publicKey } = yield* push.publicKey;
        assert.isTrue(headers["authorization"]?.endsWith(`, k=${publicKey}`));
        const claims = headers["authorization"]!.split(".")[1]!;
        assert.strictEqual(JSON.parse(Buffer.from(claims, "base64url").toString()).aud, origin);
      }),
    ),
  );

  it.effect("draws a push from the thread's symbol, else its project's icon", () =>
    run(
      Effect.gen(function* () {
        const { origin, push, pushes, update, client, session, projectIcons } = yield* setup();
        const phone = makeBrowser(origin, "phone");
        yield* push.syncClient(client("phone", { subscription: phone.subscription }), session);
        const art = () => phone.decrypt(pushes.splice(0)[0]!.body).art;
        projectIcons.set("project", { kind: "monogram", text: "PR", color: "blue" });

        yield* update(waiting(THREAD_A, "request-1"));
        assert.deepStrictEqual(art(), { status: "approval", color: "#3b82f6", letters: "PR" });

        yield* update({
          ...waiting(THREAD_A, "request-2"),
          symbol: { kind: "lucide", name: "flame", color: "orange" },
        });
        const drawn = art()!;
        assert.strictEqual(drawn.color, "#f97316");
        assert.strictEqual(drawn.outline?.length, 1);
      }),
    ),
  );

  it.effect("pushes a followed thread only to the clients that follow it", () =>
    run(
      Effect.gen(function* () {
        const { origin, push, update, client, devices, session } = yield* setup();
        const sync = (clientId: string, overrides: Partial<WebPushSyncClientInput>) =>
          push.syncClient(
            client(clientId, {
              subscription: makeBrowser(origin, clientId).subscription,
              ...overrides,
            }),
            session,
          );
        yield* sync("phone", { scope: "followed", followedThreadIds: [THREAD_A] });
        yield* sync("laptop", { scope: "followed" });
        yield* update(waiting(THREAD_A, "request-1"));
        assert.deepStrictEqual(devices(), ["phone"]);

        // Every thread alerts a client in mode All, whatever it follows. Turning push off silences it.
        yield* sync("tablet", { scope: "all", followedThreadIds: [THREAD_B] });
        yield* sync("phone", {
          scope: "followed",
          followedThreadIds: [THREAD_A],
          subscription: null,
        });
        yield* update(waiting(THREAD_A, "request-2"));
        assert.deepStrictEqual(devices(), ["tablet"]);
      }),
    ),
  );

  it.effect("drops a gone subscription, keeps the follows, and asks the browser to renew", () =>
    run(
      Effect.gen(function* () {
        const { origin, push, boot, update, client, devices, statuses, secrets, session } =
          yield* setup();
        const old = client("phone", {
          scope: "followed",
          followedThreadIds: [THREAD_A],
          subscription: makeBrowser(origin, "old").subscription,
        });
        statuses.set("old", 410);
        yield* push.syncClient(old, session);
        yield* update(waiting(THREAD_A, "request-1"));
        assert.deepStrictEqual(devices(), ["old"]);
        yield* update(waiting(THREAD_A, "request-2"));
        assert.deepStrictEqual(devices(), []);

        const bytes = yield* secrets.get("web-push-clients");
        const saved = new TextDecoder().decode(bytes._tag === "Some" ? bytes.value : undefined);
        assert.include(saved, THREAD_A);
        assert.notInclude(saved, `${origin}/old`);

        // The browser still holds the dead subscription, also after a server restart.
        const restarted = yield* boot;
        assert.deepStrictEqual(yield* restarted.syncClient(old, session), { status: "expired" });
        assert.deepStrictEqual(yield* push.syncClient(old, session), { status: "expired" });
        const renewed = { ...old, subscription: makeBrowser(origin, "new").subscription };
        assert.deepStrictEqual(yield* push.syncClient(renewed, session), { status: "subscribed" });
        yield* update(waiting(THREAD_A, "request-3"));
        assert.deepStrictEqual(devices(), ["new"]);
      }),
    ),
  );

  it.effect("sends nothing to a device whose session was revoked", () =>
    run(
      Effect.gen(function* () {
        const { origin, push, update, client, devices, sessions, session } = yield* setup();
        const lost = yield* sessions.issue({ subject: "lost-phone" });
        const subscribe = (name: string, sessionId: typeof session) =>
          push.syncClient(
            client(name, { subscription: makeBrowser(origin, name).subscription }),
            sessionId,
          );
        yield* subscribe("lost", lost.sessionId);
        yield* subscribe("phone", session);
        yield* update(waiting(THREAD_A, "request-1"));
        assert.deepStrictEqual(devices().sort(), ["lost", "phone"]);
        yield* sessions.revoke(lost.sessionId);
        yield* update(waiting(THREAD_A, "request-2"));
        assert.deepStrictEqual(devices(), ["phone"]);
      }),
    ),
  );

  it.effect("announces each finished run once, and only runs that end after subscribing", () =>
    run(
      Effect.gen(function* () {
        const { origin, push, update, client, devices, session } = yield* setup();
        const now = Effect.map(DateTime.now, (time) => time.epochMilliseconds);
        const before = yield* now;
        yield* TestClock.adjust("1 second");
        const subscribe = (name: string, onlyWhenNeeded: boolean) =>
          push.syncClient(
            client(name, { onlyWhenNeeded, subscription: makeBrowser(origin, name).subscription }),
            session,
          );
        yield* subscribe("phone", false);
        yield* subscribe("quiet", true);
        yield* update(ended("completed", "old-run", before));
        assert.deepStrictEqual(devices(), []);

        yield* update(ended("completed", "run-1", yield* now));
        yield* update(ended("completed", "run-1", yield* now));
        assert.deepStrictEqual(devices(), ["phone"]);

        yield* update(ended("failed", "run-2", yield* now));
        assert.deepStrictEqual(devices().sort(), ["phone", "quiet"]);
      }),
    ),
  );

  it.effect(
    "stays silent about a failure an automatic retry follows, or whose retry is cancelled",
    () =>
      run(
        Effect.gen(function* () {
          const { origin, push, update, client, devices, session } = yield* setup();
          yield* push.syncClient(
            client("phone", { subscription: makeBrowser(origin, "phone").subscription }),
            session,
          );
          const now = Effect.map(DateTime.now, (time) => time.epochMilliseconds);
          yield* TestClock.adjust("1 second");
          const failed = ended("failed", "run-1", yield* now);
          yield* update({ ...failed, autoRetry: {} } as OrchestrationV2ThreadShell);
          yield* update({ ...failed, autoRetry: null } as OrchestrationV2ThreadShell);
          assert.deepStrictEqual(devices(), []);
          yield* update(ended("failed", "run-2", yield* now));
          assert.deepStrictEqual(devices(), ["phone"]);
        }),
      ),
  );

  it.effect("refuses a subscription that names a private address or a bad key", () =>
    run(
      Effect.gen(function* () {
        const { origin, push, client, session } = yield* setup();
        const { subscription } = makeBrowser(origin, "phone");
        const refusal = (change: Partial<typeof subscription>) =>
          push
            .syncClient(client("phone", { subscription: { ...subscription, ...change } }), session)
            .pipe(
              Effect.flip,
              Effect.map((error) => ("field" in error ? error.field : null)),
            );
        assert.strictEqual(yield* refusal({ endpoint: "http://192.168.1.1/x" }), "endpoint");
        assert.strictEqual(yield* refusal({ p256dh: "AAAA" }), "p256dh");
        assert.strictEqual(yield* refusal({ auth: "AAAA" }), "auth");
      }),
    ),
  );
});
