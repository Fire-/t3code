import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  ChatAttachment,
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
