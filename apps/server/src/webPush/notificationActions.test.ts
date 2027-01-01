import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { AuthCreatePairingCredentialInput } from "@t3tools/contracts/auth";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { WEB_PUSH_ACTION_HEADER, WEB_PUSH_ACTION_PATH } from "@t3tools/contracts/webPush";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as NotificationActions from "./notificationActions.ts";

const live = { type: "live", providerSessionId: "session" };
const approval = (id: string, status: "pending" | "resolved") => ({
  id,
  kind: "command",
  status,
  responseCapability: live,
});
const question = {
  id: "question-request",
  kind: "user_input",
  status: "pending",
  responseCapability: live,
};

const setup = Effect.fnUntraced(function* () {
  const dispatched: Array<OrchestrationV2Command> = [];
  const shell = { activityRunStatus: null as string | null, status: "completed" };
  const threads = {
    // The old approval is answered and a newer one now waits.
    getThreadRecords: () =>
      Effect.succeed({
        thread: {},
        runtimeRequests: [approval("old", "resolved"), approval("new", "pending"), question],
        turnItems: [
          {
            type: "user_input_request",
            requestId: "question-request",
            questions: [{ id: "q1", header: "h", question: "Which one?", options: [] }],
          },
        ],
      }),
    getThreadShell: () => Effect.sync(() => ({ ...shell, archivedAt: null, deletedAt: null })),
    dispatch: (command: OrchestrationV2Command) =>
      Effect.sync(() => {
        dispatched.push(command);
        return { sequence: 1, storedEvents: [], replayed: false };
      }),
  };
  const services = yield* Layer.build(
    EnvironmentAuth.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provideMerge(SessionStore.layer),
      Layer.provide(SqlitePersistence.layerMemory),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ServerEnvironment.layerIdentity),
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3code-notification-actions-test-" }),
      ),
    ),
  );
  const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
  const sessions = Context.get(services, SessionStore.SessionStore);
  yield* HttpRouter.serve(NotificationActions.routeLayer, {
    disableListenLog: true,
    disableLogger: true,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeedContext(services),
        Layer.succeed(
          ThreadManagement.ThreadManagementService,
          threads as unknown as ThreadManagement.ThreadManagementService["Service"],
        ),
        Layer.succeed(ServerRuntimeStartup.ServerRuntimeStartup, {
          enqueueCommand: (effect: Effect.Effect<unknown>) => effect,
        } as unknown as ServerRuntimeStartup.ServerRuntimeStartup["Service"]),
        Layer.succeed(DocumentText.DocumentText, {} as DocumentText.DocumentText["Service"]),
      ),
    ),
    Layer.build,
  );
  const browser = Effect.fnUntraced(function* (
    scopes?: AuthCreatePairingCredentialInput["scopes"],
  ) {
    const { credential } = yield* auth.issuePairingCredential(scopes ? { scopes } : undefined);
    const created = yield* auth.createBrowserSession(credential, { deviceType: "mobile" });
    return {
      cookie: `${created.cookieName ?? sessions.cookieName}=${created.sessionToken}`,
      token: created.sessionToken,
    };
  });
  const client = yield* HttpClient.HttpClient;
  const press = (body: unknown, headers: Record<string, string>) =>
    client
      .execute(
        HttpClientRequest.post(WEB_PUSH_ACTION_PATH, { headers }).pipe(
          HttpClientRequest.bodyJsonUnsafe(body),
        ),
      )
      .pipe(Effect.map((response) => response.status));
  return { auth, sessions, browser, press, dispatched, shell };
});

const testLayer = Layer.mergeAll(
  NodeHttpServer.layerTest,
  NodeServices.layer,
  NodeCryptoLayer.layer,
);

const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof testLayer> | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(testLayer));

const mark = { [WEB_PUSH_ACTION_HEADER]: "1" };
const approve = { action: "approve", threadId: "thread-a", requestId: "new" };

describe("notification actions endpoint", () => {
  it.effect("takes a press only from this origin's live session with the operate scope", () =>
    run(
      Effect.gen(function* () {
        const { auth, sessions, browser, press, dispatched } = yield* setup();
        const owner = yield* browser();
        const signedIn = { ...mark, cookie: owner.cookie };

        assert.strictEqual(yield* press(approve, mark), 401);
        assert.strictEqual(yield* press(approve, { cookie: owner.cookie }), 403);
        assert.strictEqual(
          yield* press(approve, { ...signedIn, origin: "https://elsewhere.example" }),
          401,
        );
        const reader = yield* browser(["orchestration:read"]);
        assert.strictEqual(yield* press(approve, { ...mark, cookie: reader.cookie }), 403);
        assert.strictEqual(yield* press({ ...approve, requestId: "" }, signedIn), 400);
        assert.strictEqual(
          yield* press({ action: "reply", threadId: "thread-a", text: "  " }, signedIn),
          400,
        );
        assert.deepStrictEqual(dispatched, []);

        assert.strictEqual(yield* press(approve, signedIn), 200);
        assert.strictEqual(dispatched.length, 1);

        const session = yield* sessions.verify(owner.token);
        yield* auth.revokeSession(session.sessionId);
        assert.strictEqual(yield* press(approve, signedIn), 401);
        assert.strictEqual(dispatched.length, 1);
      }),
    ),
  );

  it.effect("answers only the request the notification named", () =>
    run(
      Effect.gen(function* () {
        const { browser, press, dispatched } = yield* setup();
        const signedIn = { ...mark, cookie: (yield* browser()).cookie };

        // An old notification, with a newer approval pending: nothing is approved.
        assert.strictEqual(yield* press({ ...approve, requestId: "old" }, signedIn), 409);
        // Nor does a button of one kind answer a request of another.
        assert.strictEqual(
          yield* press({ ...approve, requestId: "question-request" }, signedIn),
          409,
        );
        assert.strictEqual(
          yield* press(
            { action: "reply", threadId: "thread-a", requestId: "new", text: "yes" },
            signedIn,
          ),
          409,
        );
        assert.deepStrictEqual(dispatched, []);

        assert.strictEqual(yield* press({ ...approve, action: "deny" }, signedIn), 200);
        assert.strictEqual(
          yield* press(
            { action: "reply", threadId: "thread-a", requestId: "question-request", text: "B" },
            signedIn,
          ),
          200,
        );
        assert.deepStrictEqual(
          dispatched.map((command): unknown =>
            command.type === "runtime-request.respond"
              ? [command.requestId, command.decision, command.answers, command.creationSource]
              : command.type,
          ),
          [
            ["new", "decline", undefined, "web"],
            ["question-request", undefined, { q1: "B" }, "web"],
          ],
        );
      }),
    ),
  );

  it.effect("sends a reply the way the composer would", () =>
    run(
      Effect.gen(function* () {
        const { browser, press, dispatched, shell } = yield* setup();
        const signedIn = { ...mark, cookie: (yield* browser()).cookie };
        const reply = (followUpBehavior: "queue" | "steer") =>
          press(
            { action: "reply", threadId: "thread-a", text: "go on", followUpBehavior },
            signedIn,
          );

        assert.strictEqual(yield* reply("queue"), 200);
        shell.activityRunStatus = "running";
        assert.strictEqual(yield* reply("queue"), 200);
        assert.strictEqual(yield* reply("steer"), 200);
        assert.deepStrictEqual(
          dispatched.map((command) =>
            command.type === "message.dispatch"
              ? [command.text, command.dispatchMode.type, command.deliveryIntent]
              : command.type,
          ),
          [
            ["go on", "start_immediately", "auto"],
            ["go on", "queue_after_active", undefined],
            ["go on", "start_immediately", "steer"],
          ],
        );
      }),
    ),
  );
});
