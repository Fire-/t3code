import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import { threadAlertsClient, webPushClientState, withThreadFollowed } from "./threadFollows.ts";

const ONE = EnvironmentId.make("one");
const TWO = EnvironmentId.make("two");
const A = ThreadId.make("a");
const B = ThreadId.make("b");
const thread = (
  id: ThreadId,
  lineage: Partial<OrchestrationV2ThreadShell["lineage"]> = {},
): Pick<OrchestrationV2ThreadShell, "id" | "lineage"> => ({
  id,
  lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null, ...lineage },
});
const followsA = withThreadFollowed([], { environmentId: ONE, threadId: A }, true);

describe("threadAlertsClient", () => {
  it.each([
    ["all", ONE, thread(B), true],
    ["off", ONE, thread(A), false],
    ["followed", ONE, thread(A), true],
    ["followed", ONE, thread(B), false],
    ["followed", TWO, thread(A), false],
    ["followed", ONE, thread(B, { parentThreadId: A, sideChat: true }), true],
    ["followed", ONE, thread(B, { parentThreadId: A, relationshipToParent: "fork" }), false],
  ] as const)(
    "scope %s in environment %s (%#)",
    (notificationScope, environmentId, shell, alerts) => {
      expect(
        threadAlertsClient(
          { notificationScope, followedThreadKeys: followsA },
          environmentId,
          shell,
        ),
      ).toBe(alerts);
    },
  );
});

it("tells each server only about its own threads", () => {
  const followedThreadKeys = withThreadFollowed(
    followsA,
    { environmentId: TWO, threadId: B },
    true,
  );
  const state = (environmentId: EnvironmentId, keys: ReadonlyArray<string>) =>
    webPushClientState(
      {
        notificationScope: "followed",
        notificationsOnlyWhenNeeded: false,
        followedThreadKeys: keys,
      },
      environmentId,
    ).followedThreadIds;
  expect(state(ONE, followedThreadKeys)).toEqual([A]);
  expect(state(TWO, followedThreadKeys)).toEqual([B]);
  const unfollowed = withThreadFollowed(
    followedThreadKeys,
    { environmentId: ONE, threadId: A },
    false,
  );
  expect(state(ONE, unfollowed)).toEqual([]);
});
