import * as Schema from "effect/Schema";

export const LinkPreviewInput = Schema.Struct({
  url: Schema.String.check(Schema.isMaxLength(2_048), Schema.isPattern(/^https?:\/\//i)),
});
export type LinkPreviewInput = typeof LinkPreviewInput.Type;

/** What a web page says about itself. Written by the page, so treat every value as untrusted. */
export const LinkPreview = Schema.Struct({
  title: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  siteName: Schema.NullOr(Schema.String),
  /** Always https. */
  imageUrl: Schema.NullOr(Schema.String),
});
export type LinkPreview = typeof LinkPreview.Type;

export class LinkPreviewError extends Schema.TaggedError<LinkPreviewError>()("LinkPreviewError", {
  reason: Schema.Literals([
    "address-refused",
    "unreachable",
    "not-html",
    "too-many-redirects",
    "timed-out",
  ]),
}) {
  override get message(): string {
    return `Could not read the page's details: ${this.reason}.`;
  }
}
