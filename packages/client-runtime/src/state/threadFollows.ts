import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { type ClientSettings, notificationScopeIncludes } from "@t3tools/contracts/settings";
import type { WebPushSyncClientInput } from "@t3tools/contracts/webPush";

import { parseThreadKey, threadKey } from "./entities.ts";

// The server refuses a longer list; the newest follows matter most.
const MAX_SENT_FOLLOWS = 5_000;

type FollowableThread = Pick<OrchestrationV2ThreadShell, "id" | "lineage">;
type FollowSettings = Pick<ClientSettings, "notificationScope" | "followedThreadKeys">;

/** A subagent never alerts by itself: what it asks reaches the user through its parent. */
export const canFollowThread = (thread: Pick<FollowableThread, "lineage">): boolean =>
  thread.lineage.relationshipToParent !== "subagent";

/** Whether this client's notification scope lets the thread alert. Following a parent covers its side chats. */
export function threadAlertsClient(
  settings: FollowSettings,
  environmentId: EnvironmentId,
  thread: FollowableThread,
): boolean {
  const { parentThreadId, sideChat } = thread.lineage;
  const threadIds =
    sideChat === true && parentThreadId !== null ? [thread.id, parentThreadId] : [thread.id];
  return notificationScopeIncludes(
    settings.notificationScope,
    new Set(settings.followedThreadKeys),
    threadIds.map((threadId) => threadKey({ environmentId, threadId })),
  );
}

export function withThreadFollowed(
  followedThreadKeys: ReadonlyArray<string>,
  ref: ScopedThreadRef,
  followed: boolean,
): ReadonlyArray<string> {
  const key = threadKey(ref);
  const others = followedThreadKeys.filter((candidate) => candidate !== key);
  return followed ? [...others, key] : others;
}

/** What one environment's server needs to know about this client. */
export function webPushClientState(
  settings: FollowSettings & Pick<ClientSettings, "notificationsOnlyWhenNeeded">,
  environmentId: EnvironmentId,
): Pick<WebPushSyncClientInput, "scope" | "onlyWhenNeeded" | "followedThreadIds"> {
  return {
    scope: settings.notificationScope,
    onlyWhenNeeded: settings.notificationsOnlyWhenNeeded,
    followedThreadIds: settings.followedThreadKeys
      .map(parseThreadKey)
      .flatMap((ref) => (ref.environmentId === environmentId ? [ref.threadId] : []))
      .slice(-MAX_SENT_FOLLOWS),
  };
}
