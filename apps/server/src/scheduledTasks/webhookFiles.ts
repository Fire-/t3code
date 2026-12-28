// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Mac signs whole buffers only; a streamed body is never held whole.
import * as NodeCrypto from "node:crypto";
import { ChatAttachmentId, type ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Multipart from "effect/http/Multipart";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import {
  attachmentFileExtension,
  createPendingAttachmentId,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  removeAttachmentFiles,
  resolveAttachmentPath,
} from "../attachmentStore.ts";

export const WEBHOOK_MAX_FILES = 8;
export const WEBHOOK_MAX_FILES_BODY_BYTES = 100 * 1024 * 1024;
const WEBHOOK_MAX_TEXT_FIELDS = 64;

export class WebhookFilesError extends Schema.TaggedError<WebhookFilesError>()(
  "WebhookFilesError",
  { reason: Schema.Literals(["too_large", "invalid"]) },
) {}

const isWebhookFilesError = Schema.is(WebhookFilesError);

export interface WebhookFile {
  readonly field: string;
  readonly attachment: ChatFileAttachment;
}

export interface ReceivedWebhookFiles {
  /** Text parts by name; a repeated name keeps its first value, as form bodies do. */
  readonly fields: Readonly<Record<string, string>>;
  readonly files: ReadonlyArray<WebhookFile>;
  readonly bodyBytes: number;
  /** HMAC-SHA256 of the raw body, when the task checks signatures. */
  readonly bodyMac: Uint8Array | null;
}

// The sender's content type is not trusted; only these extensions get a specific type.
const MIME_TYPES: ReadonlyMap<string, string> = new Map([
  [".wav", "audio/wav"],
  [".json", "application/json"],
]);

const MAX_NAME_LENGTH = 255;

function cleanName(value: string): string {
  const base = (value.split(/[\\/]/).at(-1) ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  if (/^\.*$/.test(base)) return "";
  // Keep the end so the extension survives.
  let name = "";
  for (const char of Array.from(base).toReversed()) {
    if (name.length + char.length > MAX_NAME_LENGTH) break;
    name = char + name;
  }
  return name.trim();
}

/** A display name only: the stored file gets a server-chosen id. */
export function webhookFileDisplayName(filename: string, field: string): string {
  return cleanName(filename) || cleanName(field) || "file";
}

const isPendingAttachment = (attachment: ChatFileAttachment) =>
  parseThreadSegmentFromAttachmentId(attachment.id) === PENDING_ATTACHMENT_THREAD_SEGMENT;

export const deleteWebhookFiles = Effect.fn("webhookFiles.delete")(function* (
  attachmentsDir: string,
  attachments: ReadonlyArray<ChatFileAttachment>,
) {
  if (attachments.length === 0) return;
  const fileSystem = yield* FileSystem.FileSystem;
  yield* Effect.forEach(
    attachments.filter(isPendingAttachment),
    (attachment) => {
      const path = resolveAttachmentPath({ attachmentsDir, attachment });
      return path === null
        ? Effect.void
        : removeAttachmentFiles(fileSystem, path).pipe(Effect.ignore);
    },
    { discard: true },
  );
});

/**
 * Streams a multipart body: files go to pending attachments as they arrive, text parts are kept.
 * Nothing is buffered beyond `maxTextBytes` of text; any failure removes the files written.
 */
export const receiveWebhookFiles = Effect.fn("webhookFiles.receive")(function* (input: {
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Stream.Stream<Uint8Array, unknown>;
  readonly maxBytes: number;
  readonly maxTextBytes: number;
  readonly secret: string | null;
  readonly attachmentsDir: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const tooLarge = new WebhookFilesError({ reason: "too_large" });
  const hmac = input.secret === null ? null : NodeCrypto.createHmac("sha256", input.secret);
  const fields = new Map<string, string>();
  const files: Array<WebhookFile> = [];
  const written: Array<string> = [];
  let bodyBytes = 0;
  let textBytes = 0;

  const source = input.body.pipe(
    Stream.mapError(() => new WebhookFilesError({ reason: "invalid" })),
    Stream.mapEffect((chunk) => {
      bodyBytes += chunk.byteLength;
      if (bodyBytes > input.maxBytes) return Effect.fail(tooLarge);
      hmac?.update(chunk);
      return Effect.succeed(chunk);
    }),
  );
  const parts = Stream.pipeThroughChannel(
    source,
    Multipart.makeChannel<WebhookFilesError>({ ...input.headers }),
  );

  const storeFile = Effect.fnUntraced(function* (part: Multipart.File) {
    if (files.length >= WEBHOOK_MAX_FILES) return yield* tooLarge;
    const name = webhookFileDisplayName(part.name, part.key);
    const extension = attachmentFileExtension(name);
    const id = createPendingAttachmentId(extension);
    const finalPath = resolveAttachmentRelativePath({
      attachmentsDir: input.attachmentsDir,
      relativePath: `${id}${extension}`,
    });
    if (finalPath === null) return yield* new WebhookFilesError({ reason: "invalid" });
    const partPath = `${finalPath}.part`;
    written.push(partPath);
    let sizeBytes = 0;
    yield* part.content.pipe(
      Stream.map((chunk) => {
        sizeBytes += chunk.byteLength;
        return chunk;
      }),
      Stream.run(fileSystem.sink(partPath)),
    );
    // Browsers send an empty part for a file input left blank.
    if (sizeBytes === 0) return yield* fileSystem.remove(partPath, { force: true });
    yield* fileSystem.rename(partPath, finalPath);
    written.push(finalPath);
    files.push({
      field: part.key,
      attachment: {
        type: "file",
        id: ChatAttachmentId.make(id),
        name,
        mimeType: MIME_TYPES.get(extension) ?? "application/octet-stream",
        sizeBytes,
        pathOnly: true,
      },
    });
  });

  const received = Effect.gen(function* () {
    yield* fileSystem.makeDirectory(input.attachmentsDir, { recursive: true });
    yield* Stream.runForEach(parts, (part) => {
      if (part._tag === "File") return storeFile(part);
      textBytes += Buffer.byteLength(part.key) + Buffer.byteLength(part.value);
      if (textBytes > input.maxTextBytes) return Effect.fail(tooLarge);
      if (!fields.has(part.key)) fields.set(part.key, part.value);
      return Effect.void;
    });
    if (files.length === 0 && bodyBytes > input.maxTextBytes) return yield* tooLarge;
    return {
      fields: Object.fromEntries(fields),
      files,
      bodyBytes,
      bodyMac: hmac === null ? null : new Uint8Array(hmac.digest()),
    } satisfies ReceivedWebhookFiles;
  });

  return yield* received.pipe(
    Effect.provideContext(
      Multipart.limitsServices({
        maxParts: WEBHOOK_MAX_FILES + WEBHOOK_MAX_TEXT_FIELDS,
        maxFieldSize: input.maxTextBytes,
        maxFileSize: input.maxBytes,
        maxTotalSize: input.maxBytes,
        // By default a JSON part is read as a field, which would turn a JSON file into text.
        fieldMimeTypes: [],
      }),
    ),
    Effect.catchTags({
      MultipartError: (error) =>
        Effect.fail(
          // A failure while a file part streams comes back wrapped as an internal error.
          isWebhookFilesError(error.reason.cause)
            ? error.reason.cause
            : new WebhookFilesError({
                reason:
                  error.reason._tag === "Parse" || error.reason._tag === "InternalError"
                    ? "invalid"
                    : "too_large",
              }),
        ),
    }),
    Effect.mapError((error) =>
      error._tag === "WebhookFilesError" ? error : new WebhookFilesError({ reason: "invalid" }),
    ),
    Effect.onError(() =>
      Effect.forEach(
        written,
        (path) => fileSystem.remove(path, { force: true }).pipe(Effect.ignore),
        { discard: true },
      ),
    ),
  );
});
