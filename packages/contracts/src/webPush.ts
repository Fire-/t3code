import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { NotificationScope } from "./settings.ts";

const Base64Url = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]+$/),
  Schema.isMaxLength(128),
);

/** The endpoint is a capability URL: whoever holds it can push to the device, so never log it. */
export const WebPushSubscription = Schema.Struct({
  endpoint: Schema.String.check(Schema.isMaxLength(2048)),
  p256dh: Base64Url,
  auth: Base64Url,
});
export type WebPushSubscription = typeof WebPushSubscription.Type;

const WebPushLabel = TrimmedNonEmptyString.check(Schema.isMaxLength(80));

/** Notification titles in the client's language; the server has no translations. */
export const WebPushLabels = Schema.Struct({
  completed: WebPushLabel,
  failed: WebPushLabel,
  approval: WebPushLabel,
  input: WebPushLabel,
});
export type WebPushLabels = typeof WebPushLabels.Type;

/** One client's whole notification state. Each sync replaces what the server holds for it. */
export const WebPushSyncClientInput = Schema.Struct({
  clientId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  scope: NotificationScope,
  onlyWhenNeeded: Schema.Boolean,
  followedThreadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(5_000)),
  labels: WebPushLabels,
  /** Null removes the client's subscription and keeps its follows. */
  subscription: Schema.NullOr(WebPushSubscription),
});
export type WebPushSyncClientInput = typeof WebPushSyncClientInput.Type;

export const WebPushSyncClientResult = Schema.Struct({
  /** "expired": the push service rejected this subscription, so the browser needs a new one. */
  status: Schema.Literals(["subscribed", "unsubscribed", "expired"]),
});
export type WebPushSyncClientResult = typeof WebPushSyncClientResult.Type;

export const WebPushPublicKey = Schema.Struct({ publicKey: Schema.String });
export type WebPushPublicKey = typeof WebPushPublicKey.Type;

/**
 * What the service worker draws the badge and icon from. `outline` and `dots` are SVG paths in
 * a 24px box, so the worker needs no icon library.
 */
export const WebPushArt = Schema.Struct({
  status: Schema.Literals(["completed", "failed", "approval", "input"]),
  color: Schema.optionalKey(Schema.String),
  outline: Schema.optionalKey(Schema.Array(Schema.String)),
  dots: Schema.optionalKey(Schema.Array(Schema.String)),
  letters: Schema.optionalKey(Schema.String),
  emoji: Schema.optionalKey(Schema.String),
  /** A server path to a picture for the large icon. */
  picture: Schema.optionalKey(Schema.String),
});
export type WebPushArt = typeof WebPushArt.Type;

/** What the service worker shows. Never carries message text. */
export const WebPushPayload = Schema.Struct({
  title: Schema.String,
  body: Schema.String,
  tag: Schema.String,
  path: Schema.String,
  art: Schema.optionalKey(WebPushArt),
});
export type WebPushPayload = typeof WebPushPayload.Type;

export class WebPushStateError extends Schema.TaggedError<WebPushStateError>()(
  "WebPushStateError",
  {
    operation: Schema.Literals(["read-key", "create-key", "save-clients"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "The server could not read or save its push notification state.";
  }
}

export class WebPushSubscriptionError extends Schema.TaggedError<WebPushSubscriptionError>()(
  "WebPushSubscriptionError",
  { field: Schema.Literals(["endpoint", "p256dh", "auth"]) },
) {
  override get message(): string {
    return "The browser's push subscription is not valid.";
  }
}
