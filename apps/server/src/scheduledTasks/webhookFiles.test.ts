// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no createHmac.
import * as NodeCrypto from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import { receiveWebhookFiles, WEBHOOK_MAX_FILES, webhookFileDisplayName } from "./webhookFiles.ts";

const encodeForm = (form: FormData) =>
  Effect.promise(async () => {
    const request = new Request("http://hook.local", { method: "POST", body: form });
    return {
      contentType: request.headers.get("content-type")!,
      bytes: new Uint8Array(await request.arrayBuffer()),
    };
  });

const inChunks = (bytes: Uint8Array, size: number) =>
  Stream.fromIterable(
    Array.from({ length: Math.ceil(bytes.byteLength / size) }, (_, index) =>
      bytes.subarray(index * size, (index + 1) * size),
    ),
  );

const receive = Effect.fn("receive")(function* (
  form: FormData,
  options: {
    readonly maxBytes?: number;
    readonly maxTextBytes?: number;
    readonly secret?: string;
  } = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped();
  const { contentType, bytes } = yield* encodeForm(form);
  const result = yield* receiveWebhookFiles({
    headers: { "content-type": contentType },
    body: inChunks(bytes, 7),
    maxBytes: options.maxBytes ?? 1024 * 1024,
    maxTextBytes: options.maxTextBytes ?? 1024 * 1024,
    secret: options.secret ?? null,
    attachmentsDir,
  }).pipe(Effect.result);
  const stored = yield* fileSystem.readDirectory(attachmentsDir, { recursive: true });
  const storedFiles = yield* Effect.filter(stored, (entry) =>
    fileSystem.stat(`${attachmentsDir}/${entry}`).pipe(Effect.map((info) => info.type === "File")),
  );
  return { result, bytes, attachmentsDir, storedFiles };
});

const wav = Uint8Array.from({ length: 4096 }, (_, index) => (index * 31) % 256);

describe("receiveWebhookFiles", () => {
  it.effect(
    "stores files as path-only attachments and keeps the first value of each text part",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const form = new FormData();
        form.append("report", '{"note":"clipped"}');
        form.append("report", "ignored");
        form.append("audio", new Blob([wav], { type: "image/png" }), "../../2026-12-21.wav");
        form.append("sidecar", new Blob(['{"ok":true}'], { type: "application/json" }), "s.json");
        form.append("blank", new Blob([]), "");
        const { result, bytes, attachmentsDir, storedFiles } = yield* receive(form, {
          secret: "hook-secret",
        });
        assert.isTrue(result._tag === "Success");
        if (result._tag !== "Success") return;
        const received = result.success;
        assert.deepEqual(received.fields, { report: '{"note":"clipped"}' });
        assert.equal(received.bodyBytes, bytes.byteLength);
        assert.deepEqual(
          received.files.map(({ field, attachment }) => [
            field,
            attachment.name,
            attachment.mimeType,
            attachment.sizeBytes,
            attachment.pathOnly,
          ]),
          [
            ["audio", "2026-12-21.wav", "audio/wav", wav.byteLength, true],
            ["sidecar", "s.json", "application/json", 11, true],
          ],
        );
        assert.equal(storedFiles.length, 2);
        const audioPath = resolveAttachmentPath({
          attachmentsDir,
          attachment: received.files[0]!.attachment,
        });
        assert.deepEqual(yield* fileSystem.readFile(audioPath!), wav);
        const mac = NodeCrypto.createHmac("sha256", "hook-secret").update(bytes).digest();
        assert.deepEqual(received.bodyMac, new Uint8Array(mac));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects bodies over the caps and removes every file it wrote", () =>
    Effect.gen(function* () {
      const tooMany = new FormData();
      for (let index = 0; index <= WEBHOOK_MAX_FILES; index += 1) {
        tooMany.append(`file${index}`, new Blob([wav]), `${index}.wav`);
      }
      const overTotal = new FormData();
      overTotal.append("a", new Blob([wav]), "a.wav");
      overTotal.append("b", new Blob([wav]), "b.wav");
      const textOnly = new FormData();
      textOnly.append("report", "x".repeat(2048));

      for (const [label, form, options] of [
        ["too many files", tooMany, {}],
        ["over the total", overTotal, { maxBytes: 6000 }],
        ["text over its cap", textOnly, { maxTextBytes: 1024 }],
      ] as const) {
        const { result, storedFiles } = yield* receive(form, options);
        assert.deepEqual(
          [label, result._tag === "Failure" ? result.failure.reason : "received", storedFiles],
          [label, "too_large", []],
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects a body that is not multipart", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped();
      const result = yield* receiveWebhookFiles({
        headers: { "content-type": "multipart/form-data; boundary=x" },
        body: Stream.make(new TextEncoder().encode("--y\r\nnot a part")),
        maxBytes: 1024,
        maxTextBytes: 1024,
        secret: null,
        attachmentsDir,
      }).pipe(Effect.result);
      assert.isTrue(result._tag === "Failure");
      assert.deepEqual(yield* fileSystem.readDirectory(attachmentsDir), []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("webhookFileDisplayName", () => {
  it("keeps only a clean base name, falling back to the field", () => {
    assert.equal(webhookFileDisplayName("C:\\Users\\x\\clip.wav", "audio"), "clip.wav");
    assert.equal(webhookFileDisplayName("a\u202Egnp.wav\u0000", "audio"), "agnp.wav");
    assert.equal(webhookFileDisplayName("..", "audio"), "audio");
    assert.equal(webhookFileDisplayName("", ""), "file");
    const long = webhookFileDisplayName(`${"n".repeat(400)}.wav`, "audio");
    assert.equal(long.length, 255);
    assert.isTrue(long.endsWith(".wav"));
  });
});
