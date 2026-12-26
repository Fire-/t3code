import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ChatAttachment,
  getProviderAttachmentLimitError,
  isImageOriginalAttachment,
  isPathOnlyAttachment,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "./chatAttachment.ts";

const decodeAttachment = Schema.decodeUnknownEffect(ChatAttachment);
const encodeAttachment = Schema.encodeEffect(ChatAttachment);

it.effect("tolerates attachment types from newer builds", () =>
  Effect.gen(function* () {
    const attachment = yield* decodeAttachment({
      type: "somethingnew",
      id: "thread-1-00000000-0000-4000-8000-000000000003-glb",
      name: "scene.glb",
      mimeType: "model/gltf-binary",
      sizeBytes: 12,
    });
    assert.strictEqual(attachment.type, "somethingnew");
  }),
);

it.effect("writes a file past the usual cap in a form older readers accept", () =>
  Effect.gen(function* () {
    const sizeBytes = 300 * 1024 * 1024;
    const file = {
      type: "file" as const,
      id: "thread-1-00000000-0000-4000-8000-000000000004-mp4",
      name: "recording.mp4",
      mimeType: "video/mp4",
      sizeBytes,
    };
    const wire = yield* encodeAttachment(file);
    // Older readers reject the whole thread when `sizeBytes` is past the cap they know.
    assert.deepStrictEqual(wire, {
      ...file,
      sizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
      fullSizeBytes: sizeBytes,
    });
    assert.deepStrictEqual(yield* decodeAttachment(wire), file);
  }),
);

it.effect("links a kept original to its image and still reads links from older writers", () =>
  Effect.gen(function* () {
    const file = {
      type: "file" as const,
      id: "thread-1-00000000-0000-4000-8000-000000000005-webp",
      name: "clip.webp",
      mimeType: "image/webp",
      sizeBytes: 12,
    };
    assert.deepStrictEqual(yield* decodeAttachment(file), file);
    const original = { ...file, originalOf: "thread-1-00000000-0000-4000-8000-000000000006-jpg" };
    const decoded = yield* decodeAttachment(original);
    assert.deepStrictEqual(decoded, original);
    assert.isTrue(isImageOriginalAttachment(decoded));
    assert.isFalse(isImageOriginalAttachment(yield* decodeAttachment(file)));
  }),
);

it("leaves kept originals out of the inline image byte total", () => {
  const image = { type: "image" as const, mimeType: "image/png", sizeBytes: 10 * 1024 * 1024 };
  const original = {
    type: "file" as const,
    mimeType: "image/png",
    sizeBytes: 50 * 1024 * 1024,
    originalOf: "image",
  };
  const unlinked = { type: "file" as const, mimeType: "image/png", sizeBytes: original.sizeBytes };
  assert.isUndefined(getProviderAttachmentLimitError([image, original, image, original]));
  assert.isDefined(getProviderAttachmentLimitError([image, unlinked, image, unlinked]));
});

it.effect("keeps a file's path-only mark through the wire form", () =>
  Effect.gen(function* () {
    const file = {
      type: "file" as const,
      id: "pending-00000000-0000-4000-8000-000000000005-wav",
      name: "report.wav",
      mimeType: "audio/wav",
      sizeBytes: 64,
      pathOnly: true as const,
    };
    const decoded = yield* decodeAttachment(yield* encodeAttachment(file));
    assert.deepStrictEqual(decoded, file);
    assert.isTrue(isPathOnlyAttachment(decoded));
    const { pathOnly: _pathOnly, ...composerFile } = file;
    assert.isFalse(isPathOnlyAttachment(composerFile));
    assert.isFalse(isPathOnlyAttachment({ ...composerFile, type: "image", mimeType: "image/png" }));
  }),
);
