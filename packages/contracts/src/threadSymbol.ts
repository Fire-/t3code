import * as Schema from "effect/Schema";

import { ProjectIconColor, ProjectLucideIconName, ProjectMonogramText } from "./project.ts";

/** SHA-256 of the picture's bytes, which is also the name the server serves it under. */
export const ThreadSymbolPictureId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export type ThreadSymbolPictureId = typeof ThreadSymbolPictureId.Type;

/** The page sends a 192px PNG, so this is far above what a real picture needs. */
export const THREAD_SYMBOL_PICTURE_MAX_BASE64_LENGTH = 350_000;

export const ThreadSymbolPictureUploadInput = Schema.Struct({
  /** A PNG, base64 encoded. */
  data: Schema.String.check(Schema.isMaxLength(THREAD_SYMBOL_PICTURE_MAX_BASE64_LENGTH)),
});
export type ThreadSymbolPictureUploadInput = typeof ThreadSymbolPictureUploadInput.Type;

export const ThreadSymbolPictureUploadResult = Schema.Struct({ picture: ThreadSymbolPictureId });
export type ThreadSymbolPictureUploadResult = typeof ThreadSymbolPictureUploadResult.Type;

export class ThreadSymbolPictureError extends Schema.TaggedError<ThreadSymbolPictureError>()(
  "ThreadSymbolPictureError",
  {
    reason: Schema.Literals(["not-a-png", "too-large", "write-failed"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return "The server could not save the picture.";
  }
}

export const THREAD_SYMBOL_PICTURE_ROUTE_PREFIX = "/api/thread-symbol-pictures";

/** Where the server serves a saved picture. */
export const threadSymbolPicturePath = (picture: ThreadSymbolPictureId) =>
  `${THREAD_SYMBOL_PICTURE_ROUTE_PREFIX}/${picture}`;

/** A picture replaces the mark on the large icon only; the small badge cannot show one. */
const picture = Schema.optional(ThreadSymbolPictureId);

/** What stands for a thread in its notifications. */
export const ThreadSymbol = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("lucide"),
    name: ProjectLucideIconName,
    color: ProjectIconColor,
    picture,
  }),
  Schema.Struct({
    kind: Schema.Literal("monogram"),
    /** One or two letters or numbers; the server checks the count. */
    text: ProjectMonogramText,
    color: ProjectIconColor,
    picture,
  }),
]);
export type ThreadSymbol = typeof ThreadSymbol.Type;
