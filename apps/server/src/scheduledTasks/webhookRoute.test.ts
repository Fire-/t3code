import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isPathOnlyAttachment } from "@t3tools/contracts/chatAttachment";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as TestClock from "effect/testing/TestClock";

import { RELAY_HOOK_DELIVERY_TYP, signRelayJwt } from "@t3tools/shared/relayJwt";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import {
  ScheduledTaskWebhookDeliveryId,
  ScheduledTaskError,
} from "@t3tools/contracts/scheduledTask";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CLOUD_MINT_PUBLIC_KEY, RELAY_ISSUER_SECRET, RELAY_URL_SECRET } from "../cloud/config.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { makeThread } from "../../testkit/PersistenceFixtures.ts";
import {
  makeScheduledTaskServiceLayer,
  type ScheduledTaskDepsOptions,
} from "../../testkit/ScheduledTaskHarness.ts";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RelayDeliveryProof from "./RelayDeliveryProof.ts";
import {
  ScheduledTaskService,
  type WebhookTriggerRequest,
  type WebhookTriggerResult,
} from "./ScheduledTaskService.ts";
import { WEBHOOK_MAX_FILES } from "./webhookFiles.ts";
import { WEBHOOK_MAX_BODY_BYTES } from "./webhookRoute.ts";
import * as WebhookRoute from "./webhookRoute.ts";

class WebhookTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.webhooks) {}

const relayIssuer = "https://relay.example.test";
const mintKeys = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const linkedSecrets: ReadonlyMap<string, string> = new Map([
  [CLOUD_MINT_PUBLIC_KEY, mintKeys.publicKey],
  [RELAY_ISSUER_SECRET, relayIssuer],
  // Nothing listens here, so mint key discovery fails.
  [RELAY_URL_SECRET, "http://127.0.0.1:9"],
]);

const relayProof = Effect.fn("relayProof")(function* (claims: {
  readonly environmentId: EnvironmentId;
  readonly deliveryId: string;
  readonly receivedAt: string;
  readonly hookId: string;
  readonly privateKey?: string;
  readonly kid?: string;
}) {
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
  return yield* signRelayJwt({
    privateKey: claims.privateKey ?? mintKeys.privateKey,
    typ: RELAY_HOOK_DELIVERY_TYP,
    kid: claims.kid,
    payload: {
      iss: relayIssuer,
      aud: `t3-env:${claims.environmentId}`,
      sub: claims.environmentId,
      jti: `proof:${claims.deliveryId}`,
      iat: now,
      exp: now + 3_600,
      environmentId: claims.environmentId,
      deliveryId: claims.deliveryId,
      receivedAt: claims.receivedAt,
      hookId: claims.hookId,
    },
  }).pipe(Effect.provide(PlatformNodeCrypto.layerSignature));
});

const makeWebhookRouteHarness = (
  trigger?: (
    request: WebhookTriggerRequest,
  ) => Effect.Effect<WebhookTriggerResult, ScheduledTaskError>,
  serviceOptions: ScheduledTaskDepsOptions = {},
) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const workflowDeliveries: Array<Parameters<Workflows.Workflows["Service"]["deliver"]>[0]> = [];
    const layerNode = Layer.mergeAll(
      NodeServices.layer,
      PlatformNodeCrypto.layer,
      PlatformNodeCrypto.layerSignature,
    );
    const layerConfig = ServerConfig.layerTest("/repo", {
      prefix: "t3-webhook-route-",
    }).pipe(Layer.provide(layerNode));
    const layerSecretStore = ServerSecretStore.layer.pipe(
      Layer.provide(layerConfig),
      Layer.provide(layerNode),
    );
    const layerEnvironment = ServerEnvironment.layer.pipe(
      Layer.provide(
        Layer.mergeAll(layerConfig, layerSecretStore, ServerSettings.layerTest(), layerNode),
      ),
    );
    const services = yield* Layer.build(makeScheduledTaskServiceLayer(serviceOptions)).pipe(
      Effect.orDie,
    );
    const real = Context.get(services, ScheduledTaskService);
    const layerObservedScheduledTasks = Layer.succeed(
      ScheduledTaskService,
      trigger === undefined ? real : ScheduledTaskService.of({ ...real, triggerWebhook: trigger }),
    );
    const layerWorkflows = Layer.succeed(
      Workflows.Workflows,
      Workflows.Workflows.of({
        ...Workflows.off,
        deliver: (delivery) =>
          Effect.sync(() => {
            workflowDeliveries.push(delivery);
            return delivery.token === "tok" ? Option.some({ runId: "run-1" }) : Option.none();
          }).pipe(
            Effect.filterOrFail(
              () => delivery.token !== "busy",
              () => new Workflows.WorkflowHookBusyError({ hook: "push" }),
            ),
          ),
      }),
    );

    const seedContext = yield* Layer.build(Layer.mergeAll(layerSecretStore, layerEnvironment)).pipe(
      Effect.orDie,
    );
    const secretStore = Context.get(seedContext, ServerSecretStore.ServerSecretStore);
    const env = Context.get(seedContext, ServerEnvironment.ServerEnvironment);
    const environmentId = yield* env.getEnvironmentId;
    for (const [name, value] of linkedSecrets) {
      yield* secretStore.set(name, new TextEncoder().encode(value)).pipe(Effect.orDie);
    }

    const routes = HttpApiBuilder.layer(WebhookTestApi).pipe(
      Layer.provide(WebhookRoute.layer),
      Layer.provide(RelayDeliveryProof.layer.pipe(Layer.provide(FetchHttpClient.layer))),
      Layer.provide(layerObservedScheduledTasks),
      Layer.provide(Layer.mergeAll(layerWorkflows, ManagedPolicy.layerTest())),
      Layer.provide(Layer.succeed(ServerSecretStore.ServerSecretStore, secretStore)),
      Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, env)),
      Layer.provide(
        HttpPlatform.layer.pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(Etag.layerWeak),
        ),
      ),
      Layer.provide(layerNode),
      Layer.provideMerge(Layer.succeed(Clock.Clock, clock)),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    return { handler, environmentId, workflowDeliveries, services };
  });

const seedThread = Effect.fn("seedThread")(function* (threadId: ThreadId, projectId: ProjectId) {
  const eventSink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  yield* eventSink.write({
    events: [
      {
        id: EventId.make(`seed:thread:${threadId}`),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: makeThread(threadId, now, { projectId }),
      },
    ],
  });
});

const post = (
  path: string,
  body: string | Uint8Array<ArrayBuffer>,
  headers: Record<string, string> = {},
) => new Request(`http://env.local${path}`, { method: "POST", body, headers });

describe("webhook route", () => {
  it.effect("a workflow's hook starts a run and never reaches the scheduled tasks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let tasks = 0;
        const { handler, workflowDeliveries } = yield* makeWebhookRouteHarness(() => {
          tasks += 1;
          return Effect.succeed({ _tag: "not_found" });
        });
        const send = (token: string) =>
          Effect.promise(() =>
            handler(
              post(`/api/hooks/wf-inbound.push/${token}?a=1`, "hello", { "X-Delivery": "d1" }),
            ),
          );
        const accepted = yield* send("tok");
        expect(accepted.status).toBe(202);
        expect(yield* Effect.promise(() => accepted.json())).toEqual({ runId: "run-1" });
        expect((yield* send("wrong")).status).toBe(404);
        const busy = yield* send("busy");
        expect([busy.status, busy.headers.get("retry-after")]).toEqual([429, "60"]);
        expect(yield* Effect.promise(() => busy.json())).toEqual({ error: "rate_limited" });
        expect(tasks).toBe(0);
        expect(workflowDeliveries[0]).toMatchObject({
          hookId: "wf-inbound.push",
          request: {
            method: "POST",
            query: "a=1",
            body: "hello",
            headers: { "x-delivery": "d1" },
          },
        });
      }),
    ),
  );

  it.effect("trusts the relay's delivery id and receive time only with its signed proof", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const receivedAt = "2026-10-04T10:00:00.000Z";
        yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(receivedAt)));
        const received: Array<WebhookTriggerRequest> = [];
        const { handler, environmentId } = yield* makeWebhookRouteHarness((request) => {
          received.push(request);
          return Effect.succeed({
            _tag: "accepted",
            deliveryId: ScheduledTaskWebhookDeliveryId.make("delivery:1"),
            outcome: "accepted",
          });
        });
        const send = (path: string, headers: Record<string, string>) =>
          Effect.promise(() => handler(post(path, "{}", headers)));
        const relayHeaders = {
          "x-t3-relay-delivery-id": "relay-1",
          "x-t3-relay-received-at": receivedAt,
        };
        const forged = NodeCrypto.generateKeyPairSync("ed25519", {
          privateKeyEncoding: { format: "pem", type: "pkcs8" },
          publicKeyEncoding: { format: "pem", type: "spki" },
        });
        const proof = yield* relayProof({
          environmentId,
          deliveryId: "relay-1",
          receivedAt,
          hookId: "id",
        });
        const forgedProof = yield* relayProof({
          environmentId,
          deliveryId: "relay-1",
          receivedAt,
          hookId: "id",
          privateKey: forged.privateKey,
        });
        yield* send("/api/hooks/id/tok", { ...relayHeaders, "x-t3-relay-delivery": proof });
        yield* send("/api/hooks/id/tok", relayHeaders);
        yield* send("/api/hooks/id/tok", { ...relayHeaders, "x-t3-relay-delivery": forgedProof });
        yield* send("/api/hooks/id/tok", {
          ...relayHeaders,
          "x-t3-relay-delivery-id": "relay-2",
          "x-t3-relay-delivery": proof,
        });
        yield* send("/api/hooks/other/tok", { ...relayHeaders, "x-t3-relay-delivery": proof });
        expect(received.map((request) => request.relayDeliveryId)).toEqual([
          "relay-1",
          undefined,
          undefined,
          undefined,
          undefined,
        ]);
        expect(received[0]?.receivedAt).toBe(receivedAt);
        expect(received.slice(1).every((request) => request.receivedAt === undefined)).toBe(true);

        // A proof from a key the host cannot look up yet is retried, not demoted to a direct call.
        const rotatedProof = yield* relayProof({
          environmentId,
          deliveryId: "relay-1",
          receivedAt,
          hookId: "id",
          privateKey: forged.privateKey,
          kid: "successor-key",
        });
        const retried = yield* send("/api/hooks/id/tok", {
          ...relayHeaders,
          "x-t3-relay-delivery": rotatedProof,
        });
        expect(retried.status).toBe(503);
        expect(received).toHaveLength(5);
      }),
    ),
  );

  it.effect("keeps a browser's session cookie out of the request a task reads", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const received: Array<WebhookTriggerRequest> = [];
        const { handler } = yield* makeWebhookRouteHarness((request) => {
          received.push(request);
          return Effect.succeed({
            _tag: "accepted",
            deliveryId: ScheduledTaskWebhookDeliveryId.make("delivery:1"),
            outcome: "accepted",
          });
        });
        const response = yield* Effect.promise(() =>
          handler(
            new Request("http://env.local/api/hooks/id/tok", {
              headers: { Cookie: "t3_session=session-secret", "x-github-event": "push" },
            }),
          ),
        );
        expect(response.status).toBe(202);
        expect(received[0]?.headers).not.toHaveProperty("cookie");
        expect(received[0]?.headers["x-github-event"]).toBe("push");
      }),
    ),
  );

  it.effect("rejects oversized bodies and malformed paths before reaching the service", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let calls = 0;
        const { handler } = yield* makeWebhookRouteHarness(() => {
          calls += 1;
          return Effect.succeed({ _tag: "not_found" });
        });
        const big = new Uint8Array(WEBHOOK_MAX_BODY_BYTES + 1);
        expect((yield* Effect.promise(() => handler(post("/api/hooks/id/tok", big)))).status).toBe(
          413,
        );
        expect((yield* Effect.promise(() => handler(post("/api/hooks/id", "{}")))).status).toBe(
          404,
        );
        expect(
          (yield* Effect.promise(() => handler(post("/api/hooks/id/tok/extra", "{}")))).status,
        ).toBe(404);
        expect(
          (yield* Effect.promise(() => handler(post("/api/hooks/%E0/tok", "{}")))).status,
        ).toBe(404);
        const chunked = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let sent = 0; sent <= WEBHOOK_MAX_BODY_BYTES; sent += 64 * 1024) {
              controller.enqueue(new Uint8Array(64 * 1024));
            }
            controller.close();
          },
        });
        const streamed = yield* Effect.promise(() =>
          handler(
            new Request("http://env.local/api/hooks/id/tok", {
              method: "POST",
              body: chunked,
              // Node's fetch needs duplex for streamed bodies.
              duplex: "half",
            }),
          ),
        );
        expect(streamed.status).toBe(413);
        expect(calls).toBe(0);
      }),
    ),
  );
});

const encoder = new TextEncoder();

const multipart = (parts: ReadonlyArray<Uint8Array | string>, boundary = "hex-report") => ({
  headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  head: (name: string, filename?: string) =>
    encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${filename === undefined ? "" : `; filename="${filename}"`}\r\n\r\n`,
    ),
  parts,
  tail: encoder.encode(`--${boundary}--\r\n`),
});

const formBody = (form: FormData) =>
  Effect.promise(async () => {
    const request = new Request("http://hook.local", { method: "POST", body: form });
    return {
      headers: { "content-type": request.headers.get("content-type")! },
      body: new Uint8Array(await request.arrayBuffer()),
    };
  });

/** 16 kHz mono 16-bit PCM, the shape Hex's debug report sends. */
const makeWav = (samples: number) => {
  const bytes = new Uint8Array(44 + samples * 2);
  const view = new DataView(bytes.buffer);
  bytes.set(encoder.encode("RIFF"), 0);
  view.setUint32(4, 36 + samples * 2, true);
  bytes.set(encoder.encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  bytes.set(encoder.encode("data"), 36);
  view.setUint32(40, samples * 2, true);
  for (let index = 0; index < samples; index += 1) {
    view.setInt16(44 + index * 2, Math.round(Math.sin(index / 8) * 12_000), true);
  }
  return bytes;
};

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

const saveWebhookTask = Effect.fn("saveWebhookTask")(function* (
  services: Context.Context<ScheduledTaskService>,
  overrides: Record<string, unknown> = {},
) {
  const { task } = yield* Context.get(services, ScheduledTaskService).upsert(
    yield* decodeUpsertInput({
      id: "scheduled-task:hex",
      title: "Hex reports",
      prompt: "Triage this keyboard report: {{body.report}}",
      enabled: true,
      schedule: { type: "webhook", acceptFiles: true },
      projectId: "project:hex",
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      ...overrides,
    }),
  );
  return { task, path: task.webhook!.path };
});

const acceptedDelivery = ScheduledTaskWebhookDeliveryId.make("delivery:1");

describe("webhook route with files", () => {
  it.effect("a task that accepts files gets them streamed to disk, within its caps", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const received: Array<WebhookTriggerRequest> = [];
        const { handler, services } = yield* makeWebhookRouteHarness((request) => {
          received.push(request);
          return Effect.succeed({
            _tag: "accepted",
            deliveryId: acceptedDelivery,
            outcome: "accepted",
          });
        });
        const { path } = yield* saveWebhookTask(services);
        const send = (body: Uint8Array<ArrayBuffer>, headers: Record<string, string>, to = path) =>
          Effect.promise(() => handler(post(to, body, headers))).pipe(
            Effect.map((response) => response.status),
          );

        const small = new FormData();
        small.append("report", '{"mode":"debug"}');
        small.append("audio", new Blob([makeWav(1600)]), "2026-12-21T10-00.wav");
        const smallForm = yield* formBody(small);
        expect(yield* send(smallForm.body, smallForm.headers)).toBe(202);
        expect(received[0]?.bodyText).toBe('{"report":"{\\"mode\\":\\"debug\\"}"}');
        expect(received[0]?.body.byteLength).toBe(0);
        expect(
          received[0]?.files?.files.map(({ field, attachment }) => [field, attachment.name]),
        ).toEqual([["audio", "2026-12-21T10-00.wav"]]);

        const twoMegabytes = new FormData();
        twoMegabytes.append("audio", new Blob([new Uint8Array(2 * 1024 * 1024)]), "big.wav");
        const big = yield* formBody(twoMegabytes);
        expect(yield* send(big.body, { ...big.headers, "x-t3-relay-delivery-id": "relay-1" })).toBe(
          413,
        );
        const textOnly = new FormData();
        textOnly.append("report", "x".repeat(WEBHOOK_MAX_BODY_BYTES + 1));
        const longText = yield* formBody(textOnly);
        expect(yield* send(longText.body, longText.headers)).toBe(413);
        const many = new FormData();
        for (let index = 0; index <= WEBHOOK_MAX_FILES; index += 1) {
          many.append(`file${index}`, new Blob([makeWav(16)]), `${index}.wav`);
        }
        const tooMany = yield* formBody(many);
        expect(yield* send(tooMany.body, tooMany.headers)).toBe(413);
        const wrongToken = path.replace(/[^/]+$/, "wrong");
        expect(yield* send(big.body, big.headers, wrongToken)).toBe(413);
        expect(received).toHaveLength(1);
      }),
    ),
  );

  it.effect("a task that does not accept files reads multipart as before", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const received: Array<WebhookTriggerRequest> = [];
        const { handler, services } = yield* makeWebhookRouteHarness((request) => {
          received.push(request);
          return Effect.succeed({
            _tag: "accepted",
            deliveryId: acceptedDelivery,
            outcome: "accepted",
          });
        });
        const { path } = yield* saveWebhookTask(services, { schedule: { type: "webhook" } });
        const form = new FormData();
        form.append("report", "{}");
        form.append("audio", new Blob([makeWav(16)]), "a.wav");
        const { body, headers } = yield* formBody(form);
        const response = yield* Effect.promise(() => handler(post(path, body, headers)));
        expect(response.status).toBe(202);
        expect(received[0]?.files).toBeUndefined();
        expect(received[0]?.body).toEqual(body);
        expect(received[0]?.bodyText).toBe(new TextDecoder().decode(body));
      }),
    ),
  );

  it.effect("streams a 40 MB upload to disk without holding it in memory", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const received: Array<WebhookTriggerRequest> = [];
        const { handler, services } = yield* makeWebhookRouteHarness((request) => {
          received.push(request);
          return Effect.succeed({
            _tag: "accepted",
            deliveryId: acceptedDelivery,
            outcome: "accepted",
          });
        });
        const { path } = yield* saveWebhookTask(services);
        const form = multipart([]);
        const fileBytes = 40 * 1024 * 1024;
        const chunkBytes = 256 * 1024;
        // Garbage chunks would hide the signal, so memory is read after a full collection.
        NodeV8.setFlagsFromString("--expose-gc");
        const collectGarbage = NodeVM.runInNewContext("gc") as () => void;
        const retained = () => {
          collectGarbage();
          const usage = process.memoryUsage();
          return usage.heapUsed + usage.arrayBuffers;
        };
        const samples: Array<number> = [];
        let sent = 0;
        let stage = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (stage === 0) {
              controller.enqueue(form.head("report"));
              controller.enqueue(encoder.encode('{"long":true}\r\n'));
              controller.enqueue(form.head("audio", "long.wav"));
              stage = 1;
            } else if (sent < fileBytes) {
              if (sent % (4 * 1024 * 1024) === 0) samples.push(retained());
              // A fresh buffer per chunk, so anything that kept chunks would show in memory.
              controller.enqueue(new Uint8Array(chunkBytes).fill(sent / chunkBytes));
              sent += chunkBytes;
            } else {
              controller.enqueue(encoder.encode("\r\n"));
              controller.enqueue(form.tail);
              controller.close();
            }
          },
        });
        const response = yield* Effect.promise(() =>
          handler(
            new Request(`http://env.local${path}`, {
              method: "POST",
              body,
              headers: form.headers,
              duplex: "half",
            }),
          ),
        );
        expect(response.status).toBe(202);
        const stored = received[0]?.files?.files[0]?.attachment;
        expect(stored?.sizeBytes).toBe(fileBytes);
        expect(samples).toHaveLength(10);
        expect(Math.max(...samples) - Math.min(...samples)).toBeLessThan(8 * 1024 * 1024);
        const fileSystem = yield* FileSystem.FileSystem;
        const storedPath = resolveAttachmentPath({
          attachmentsDir: Context.get(services, ServerConfig.ServerConfig).attachmentsDir,
          attachment: stored!,
        });
        expect((yield* fileSystem.stat(storedPath!)).size).toBe(BigInt(fileBytes));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  it.effect("a bound task's run message carries the report's files byte for byte, once", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sent = yield* Queue.unbounded<ThreadManagementService.ThreadManagementSendInput>();
        const { handler, services } = yield* makeWebhookRouteHarness(undefined, {
          decorateThreadManagement: (real) => ({
            ...real,
            sendToThread: (input) =>
              real.sendToThread(input).pipe(Effect.tap(() => Queue.offer(sent, input))),
          }),
        });
        const threadId = ThreadId.make("thread:hex");
        const projectId = ProjectId.make("project:hex");
        yield* seedThread(threadId, projectId).pipe(Effect.provideContext(services));
        const { task, path } = yield* saveWebhookTask(services, {
          threadId,
          threadMode: "continue",
          schedule: {
            type: "webhook",
            acceptFiles: true,
            dedupe: { replayKey: "{{headers.x-report-id}}" },
          },
        });

        const wav = makeWav(3200);
        const sidecar = encoder.encode('{"durationMs":200,"sampleRate":16000}');
        const report = '{"text":"hello wrld","model":"debug"}';
        const form = new FormData();
        form.append("report", report);
        form.append("audio", new Blob([wav], { type: "audio/wav" }), "20261221-100000.wav");
        form.append(
          "sidecar",
          new Blob([sidecar], { type: "application/json" }),
          "20261221-100000.json",
        );
        const { body, headers } = yield* formBody(form);
        const deliver = Effect.promise(() =>
          handler(post(path, body, { ...headers, "x-report-id": "report-1" })),
        );

        const first = yield* deliver;
        expect([first.status, first.headers.get("x-t3-hook-outcome")]).toEqual([202, "accepted"]);
        const message = yield* Queue.take(sent);
        expect(message.text).toContain("hello wrld");
        const attachmentsDir = Context.get(services, ServerConfig.ServerConfig).attachmentsDir;
        const fileSystem = Context.get(services, FileSystem.FileSystem);
        const listFiles = fileSystem
          .readDirectory(attachmentsDir, { recursive: true })
          .pipe(Effect.map((entries) => new Set(entries)));
        const before = yield* listFiles;

        const threadManagement = Context.get(
          services,
          ThreadManagementService.ThreadManagementService,
        );
        const { messages } = yield* threadManagement.getThreadRecords(threadId, ["messages"]);
        const runMessage = messages.find((candidate) => candidate.scheduledTaskId === task.id)!;
        expect(
          runMessage.attachments.map((attachment) => [attachment.type, attachment.name]),
        ).toEqual([
          ["file", "20261221-100000.wav"],
          ["file", "20261221-100000.json"],
        ]);
        for (const [attachment, expected] of [
          [runMessage.attachments[0]!, wav],
          [runMessage.attachments[1]!, sidecar],
        ] as const) {
          expect(isPathOnlyAttachment(attachment)).toBe(true);
          const stored = resolveAttachmentPath({ attachmentsDir, attachment });
          expect(new Uint8Array(yield* fileSystem.readFile(stored!))).toEqual(expected);
        }

        const replay = yield* deliver;
        expect([replay.status, replay.headers.get("x-t3-hook-outcome")]).toEqual([
          202,
          "duplicate",
        ]);
        const after = yield* listFiles;
        expect([...after].filter((entry) => !before.has(entry))).toEqual([]);
        const again = yield* threadManagement.getThreadRecords(threadId, ["messages"]);
        expect(
          again.messages.filter((candidate) => candidate.scheduledTaskId === task.id),
        ).toHaveLength(1);

        const service = Context.get(services, ScheduledTaskService);
        const { deliveries } = yield* service.listWebhookDeliveries({
          id: task.id,
          acceptAnyOutcome: true,
        });
        const { delivery } = yield* service.getWebhookDelivery({
          id: task.id,
          deliveryId: deliveries.find((entry) => entry.outcome === "accepted")!.id,
        });
        expect(JSON.parse(delivery.body)).toEqual({
          fields: { report },
          files: [
            {
              field: "audio",
              name: "20261221-100000.wav",
              mimeType: "audio/wav",
              sizeBytes: wav.byteLength,
            },
            {
              field: "sidecar",
              name: "20261221-100000.json",
              mimeType: "application/json",
              sizeBytes: sidecar.byteLength,
            },
          ],
        });
      }),
    ),
  );
});
