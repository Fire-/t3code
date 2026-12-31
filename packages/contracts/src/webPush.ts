import * as Schema from "effect/Schema";

import { RuntimeRequestId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "./chatAttachment.ts";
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

/**
 * Button titles and what the notification says after a press. `{text}` in `sent` and `notSent`
 * stands for the start of the typed reply.
 */
export const WebPushActionLabels = Schema.Struct({
  reply: WebPushLabel,
  replyPlaceholder: WebPushLabel,
  approve: WebPushLabel,
  deny: WebPushLabel,
  sent: WebPushLabel,
  notSent: WebPushLabel,
  approved: WebPushLabel,
  denied: WebPushLabel,
});
export type WebPushActionLabels = typeof WebPushActionLabels.Type;

const FollowUpBehavior = Schema.Literals(["queue", "steer"]);

/** One client's whole notification state. Each sync replaces what the server holds for it. */
export const WebPushSyncClientInput = Schema.Struct({
  clientId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  scope: NotificationScope,
  onlyWhenNeeded: Schema.Boolean,
  followedThreadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(5_000)),
  labels: WebPushLabels,
  /** Sent only to the server the app is served from: its worker cannot call any other. */
  actionLabels: Schema.optionalKey(WebPushActionLabels),
  followUpBehavior: Schema.optionalKey(FollowUpBehavior),
  messagePreview: Schema.optionalKey(Schema.Boolean),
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

export const WebPushAction = Schema.Struct({
  action: Schema.Literals(["reply", "approve", "deny"]),
  title: Schema.String,
  /** Chrome shows a text box for this action and hands the worker what was typed. */
  type: Schema.optionalKey(Schema.Literal("text")),
  placeholder: Schema.optionalKey(Schema.String),
  /** Replaces the notification once the server takes the action. */
  done: Schema.String,
});
export type WebPushAction = typeof WebPushAction.Type;

export const WebPushQuickActions = Schema.Struct({
  /** The thread that takes the action. A child's request belongs to the child thread. */
  threadId: ThreadId,
  /** The approval or question this notification is about; absent when a reply is a new message. */
  requestId: Schema.optionalKey(RuntimeRequestId),
  followUpBehavior: Schema.optionalKey(FollowUpBehavior),
  notSent: Schema.optionalKey(Schema.String),
  actions: Schema.Array(WebPushAction),
});
export type WebPushQuickActions = typeof WebPushQuickActions.Type;

/**
 * What the service worker shows. With message previews on, `body` carries an excerpt of the
 * thread's latest message, error, question or approval request. The payload is encrypted to
 * the device, so the push service cannot read it.
 */
export const WebPushPayload = Schema.Struct({
  title: Schema.String,
  body: Schema.String,
  tag: Schema.String,
  path: Schema.String,
  art: Schema.optionalKey(WebPushArt),
  quick: Schema.optionalKey(WebPushQuickActions),
});
export type WebPushPayload = typeof WebPushPayload.Type;

/** Where the service worker posts a pressed action, and the header only it sends. */
export const WEB_PUSH_ACTION_PATH = "/api/notification-actions";
export const WEB_PUSH_ACTION_HEADER = "x-t3-notification-action";

const ActionThreadId = ThreadId.check(Schema.isMaxLength(256));
const ActionRequestId = RuntimeRequestId.check(Schema.isMaxLength(512));

export const WebPushActionRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("reply"),
    threadId: ActionThreadId,
    requestId: Schema.optionalKey(ActionRequestId),
    text: TrimmedNonEmptyString.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
    followUpBehavior: Schema.optionalKey(FollowUpBehavior),
  }),
  Schema.Struct({
    action: Schema.Literals(["approve", "deny"]),
    threadId: ActionThreadId,
    requestId: ActionRequestId,
  }),
]);
export type WebPushActionRequest = typeof WebPushActionRequest.Type;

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
