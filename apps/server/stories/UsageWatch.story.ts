import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ThreadUsageWatch } from "@t3tools/contracts/threadUsageWatch";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";
import { type CommandBuilder, projectionOf } from "../testkit/story/ThreadCommands.ts";

const at = (hours: number) => DateTime.formatIso(DateTime.makeUnsafe(hours * 60 * 60_000));

const providerWith = (
  instance: string,
  usedPercent: number,
  options: { readonly checkedAt?: string; readonly resetsAt?: string } = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instance),
  driver: ProviderDriverKind.make(instance),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: at(0),
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt: options.checkedAt ?? at(0),
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent,
        resetsAt: options.resetsAt ?? at(5),
      },
    ],
  },
});

const codexAt = (usedPercent: number, options?: Parameters<typeof providerWith>[2]) =>
  Story.usageReadings([providerWith("codex", usedPercent, options)]);

const watcher = Thread.ref("usage-watcher");
const other = Thread.ref("usage-other");
const child = Thread.ref("usage-child");
const defaults = {
  thresholds: [80, 95],
  scope: "thread-model",
  notifyOnReset: true,
  wakeIdle: false,
} as const;

const notices = (projection: OrchestrationV2ThreadProjection) =>
  projection.messages.filter((message) => message.notification !== undefined);
const pendingOf = (projection: OrchestrationV2ThreadProjection) =>
  (projection.thread.usageWatch?.pending ?? []).map((line) => line.text);
const steered = (threadId: ThreadId, text: RegExp) => [
  Story.call(Provider.steerTurn, { threadId, text, requeuedIfUnread: true }),
  Story.succeed(Provider.steerTurn),
  Story.emit(Provider.steerUpdated(threadId, { status: "completed" })),
];

const unreadSteer = (threadId: ThreadId) => [
  Story.call(Provider.steerTurn, { threadId }),
  Story.emit(Provider.steerUpdated(threadId, { status: "pending" })),
  Story.succeed(Provider.steerTurn),
];
const setWatch = (
  label: string,
  threadId: ThreadId,
  change: (thread: OrchestrationV2ThreadProjection["thread"]) => ThreadUsageWatch | null,
): CommandBuilder => ({
  _tag: "CommandBuilder",
  label,
  threadId,
  build: (ctx, id) =>
    Effect.map(
      projectionOf(ctx.orchestrator, id),
      ({ thread }) =>
        // Builders are typed for client commands, and only the server sends this one.
        ({
          type: "thread.usage-watch.set",
          commandId: ctx.nextCommandId("usage-watch"),
          threadId: id,
          watch: change(thread),
        }) satisfies OrchestrationV2ServerCommand as never,
    ),
});

describe("Spec: usage limit notices", () => {
  const story = Story.make({
    name: "usage-watch",
    usageWatch: true,
    providers: {
      codex: { driver: "codex", reportsSteerAcceptance: true },
      claudeAgent: { driver: "claudeAgent", reportsSteerAcceptance: true },
    },
  });

  it.effect("steers one notice per threshold and reset period into the watching thread only", () =>
    story(
      codexAt(40),
      Story.runningTurn(watcher, "work"),
      Story.runningTurn(other, "other work"),
      Story.watchUsage(watcher, defaults),
      codexAt(81),
      steered(watcher, /^Usage: Codex, Session window 81% used, resets /),
      // Flapping around the threshold and a repeated reading stay quiet.
      codexAt(79),
      codexAt(82),
      codexAt(82, { checkedAt: at(1) }),
      Story.projection(watcher, (p) => assert.lengthOf(notices(p), 1)),
      codexAt(96),
      steered(watcher, /Session window 96% used/),
      codexAt(3, { checkedAt: at(6), resetsAt: at(10) }),
      steered(watcher, /^Usage: Codex, Session window has reset and is now 3% used\.$/),
      // The new period starts over.
      codexAt(80, { checkedAt: at(7), resetsAt: at(10) }),
      steered(watcher, /Session window 80% used/),
      Story.projection(watcher, (p) => assert.lengthOf(notices(p), 4)),
      Story.projection(other, (p) => assert.lengthOf(notices(p), 0)),
      Story.runs(watcher, ["running"]),
    ),
  );

  it.effect("tells a direct login nothing about another account of its provider", () => {
    const logins = (own: number, work: number) =>
      Story.usageReadings(
        [providerWith("codex", own), providerWith("codex_work", work)].map((login) => ({
          ...login,
          driver: ProviderDriverKind.make("codex"),
          auth: { status: "authenticated" as const, email: `${login.instanceId}@example.com` },
        })),
      );
    return story(
      logins(10, 10),
      Story.runningTurn(watcher, "work"),
      Story.watchUsage(watcher, defaults),
      Story.watchedUsage(["codex"]),
      logins(11, 97),
      logins(81, 98),
      steered(watcher, /^Usage: Codex, Session window 81% used/),
      Story.projection(watcher, (p) => assert.lengthOf(notices(p), 1)),
    );
  });

  it.effect(
    "tells a watched other account as another account's, and stops reading it after",
    () => {
      const readings = (
        codex: number,
        claude: number,
        options?: Parameters<typeof providerWith>[2],
      ) =>
        Story.usageReadings([
          providerWith("codex", codex),
          providerWith("claudeAgent", claude, options),
        ]);
      return story(
        readings(40, 40),
        Story.runningTurn(watcher, "work"),
        Story.runningTurn(other, "other work"),
        Story.watchUsage(other, defaults),
        Story.watchUsage(watcher, { ...defaults, accounts: ["claudeAgent"] }),
        Story.watchedUsage(["claudeAgent", "codex"]),
        readings(41, 96),
        // No headroom: the thread's own model has not run low.
        steered(
          watcher,
          /^Usage of another account, not this thread's: Claude, Session window 96% used, resets [^\n]+\.$/,
        ),
        readings(41, 3, { checkedAt: at(6), resetsAt: at(10) }),
        steered(watcher, /^Usage of another account, not this thread's: Claude, .* has reset/),
        readings(81, 3, { checkedAt: at(6), resetsAt: at(10) }),
        steered(watcher, /^Usage: Codex, Session window 81% used/),
        steered(other, /^Usage: Codex, Session window 81% used/),
        Story.projection(other, (p) => assert.lengthOf(notices(p), 1)),
        Story.when(setWatch("unwatch", watcher, () => null)),
        Story.watchedUsage(["codex"]),
      );
    },
  );

  it.effect("another account's reset does not wake a thread whose own model is out", () => {
    const readings = (claude: number, options?: Parameters<typeof providerWith>[2]) =>
      Story.usageReadings([
        providerWith("codex", 100),
        providerWith("claudeAgent", claude, options),
      ]);
    return story(
      readings(96),
      Story.runningTurn(watcher, "work"),
      Story.watchUsage(watcher, { ...defaults, wakeIdle: true, accounts: ["claudeAgent"] }),
      Story.emit(limitReached),
      readings(2, { checkedAt: at(1) }),
      Story.runs(watcher, ["failed"]),
      Story.projection(watcher, (p) => assert.match(pendingOf(p).join(), /Claude, .* has reset/)),
    );
  });

  it.effect("leaves an idle thread alone and tells its next turn once", () =>
    story(
      codexAt(40),
      Story.runningTurn(watcher, "work"),
      Story.watchUsage(watcher, defaults),
      Story.emit(Provider.turnCompleted(watcher)),
      codexAt(85),
      Story.runs(watcher, ["completed"]),
      Story.when(Thread.send(watcher, "next")),
      Story.turnStarts(
        watcher,
        /usage watch noticed:\n- Usage: Codex, Session window 85% used[\s\S]*next/,
      ),
      Story.emit(Provider.turnCompleted(watcher)),
      Story.when(Thread.send(watcher, "after")),
      Story.turnStarts(watcher, "after"),
      Story.emit(Provider.turnCompleted(watcher)),
      Story.runs(watcher, ["completed", "completed", "completed"]),
    ),
  );

  it.effect("starts a turn on an idle thread with wakeIdle, but not on a settled one", () =>
    story(
      codexAt(40),
      Story.runningTurn(watcher, "work"),
      Story.watchUsage(watcher, { ...defaults, wakeIdle: true }),
      Story.emit(Provider.turnCompleted(watcher)),
      codexAt(85),
      Story.turnStarts(watcher, /Session window 85% used/),
      Story.emit(Provider.turnCompleted(watcher)),
      Story.when(Thread.settle(watcher)),
      Story.call(Provider.unloadThread, { threadId: watcher }),
      Story.succeed(Provider.unloadThread),
      codexAt(97),
      Story.runs(watcher, ["completed", "completed"]),
      Story.projection(watcher, (p) => assert.match(pendingOf(p).join(), /97% used/)),
    ),
  );

  for (const wakeIdle of [false, true]) {
    it.effect(`keeps a notice its turn never read, wakeIdle ${wakeIdle}`, () =>
      story(
        codexAt(40),
        Story.runningTurn(watcher, "work"),
        Story.watchUsage(watcher, { ...defaults, wakeIdle }),
        codexAt(85),
        Story.call(Provider.steerTurn, { threadId: watcher }),
        Story.emit(Provider.steerUpdated(watcher, { status: "pending" })),
        Story.succeed(Provider.steerTurn),
        Story.emit(Provider.turnCompleted(watcher)),
        ...(wakeIdle
          ? [
              ...Story.turnStarts(watcher, /85% used/),
              Story.emit(Provider.turnCompleted(watcher)),
              Story.runs(watcher, ["completed", "completed"]),
            ]
          : [
              Story.runs(watcher, ["completed"]),
              Story.projection(watcher, (p) => {
                assert.lengthOf(pendingOf(p), 1);
                assert.equal(
                  p.turnItems.find((item) => item.type === "notification")?.status,
                  "cancelled",
                );
              }),
            ]),
      ),
    );
  }

  it.effect("never wakes a thread the user stopped", () =>
    story(
      codexAt(40),
      Story.runningTurn(watcher, "work"),
      Story.watchUsage(watcher, { ...defaults, wakeIdle: true }),
      codexAt(85),
      Story.call(Provider.steerTurn, { threadId: watcher }),
      Story.emit(Provider.steerUpdated(watcher, { status: "pending" })),
      Story.succeed(Provider.steerTurn),
      Story.when(Thread.stop(watcher)),
      Story.turnInterrupts(watcher),
      Story.runs(watcher, ["interrupted"]),
      Story.projection(watcher, (p) => assert.lengthOf(pendingOf(p), 1)),
    ),
  );

  it.effect("survives a restart without repeating a threshold", () =>
    story(
      codexAt(40),
      Story.runningTurn(watcher, "work"),
      Story.watchUsage(watcher, defaults),
      Story.emit(Provider.turnCompleted(watcher)),
      codexAt(85),
      Story.reconcile("startup"),
      codexAt(86, { checkedAt: at(1) }),
      Story.watchedUsage(["codex"]),
      Story.projection(watcher, (p) => assert.lengthOf(pendingOf(p), 1)),
      codexAt(96, { checkedAt: at(2) }),
      Story.projection(watcher, (p) => {
        assert.lengthOf(pendingOf(p), 1);
        assert.match(pendingOf(p).join(), /96% used/);
      }),
      Story.runs(watcher, ["completed"]),
    ),
  );

  it.effect("follows the thread to its new model and drops the watch on archive", () => {
    const readings = (codex: number, claude: number) =>
      Story.usageReadings([providerWith("codex", codex), providerWith("claudeAgent", claude)]);
    return story(
      readings(40, 85),
      Story.runningTurn(watcher, "work"),
      Story.watchUsage(watcher, defaults),
      Story.emit(Provider.turnCompleted(watcher)),
      Story.watchedUsage(["codex"]),
      readings(41, 86),
      Story.projection(watcher, (p) => assert.lengthOf(pendingOf(p), 0)),
      Story.when(
        Thread.setModel(watcher, {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-test",
        }),
      ),
      Story.projection(watcher, (p) => assert.match(pendingOf(p).join(), /^Usage: Claude/)),
      Story.watchedUsage(["claudeAgent"]),
      Story.when(Thread.archive(watcher)),
      Story.call(Provider.unloadThread, { threadId: watcher }),
      Story.succeed(Provider.unloadThread),
      Story.watchedUsage([]),
      Story.when(Thread.unarchive(watcher)),
      readings(99, 99),
      Story.projection(watcher, (p) => assert.isNull(p.thread.usageWatch)),
      Story.runs(watcher, ["completed"]),
    );
  });

  it.effect("a subagent does not inherit its parent's watch", () =>
    story(
      codexAt(40),
      Story.runningTurn(watcher, "work"),
      Story.watchUsage(watcher, { ...defaults, wakeIdle: true }),
      Story.when(Thread.delegate(watcher, "child job", { as: child })),
      Story.turnStarts(child, /child job/),
      Story.projection(child, (p) => assert.isNull(p.thread.usageWatch)),
      codexAt(85),
      steered(watcher, /85% used/),
      Story.projection(child, (p) => assert.lengthOf(notices(p), 0)),
      Story.when(setWatch("unwatch", watcher, () => null)),
      Story.watchedUsage([]),
    ),
  );

  it.effect("drops a watch a subagent inherited before, and keeps one it asked for", () =>
    story(
      codexAt(40),
      Story.runningTurn(watcher, "work"),
      Story.advance("1 minute"),
      Story.when(Thread.delegate(watcher, "child job", { as: child })),
      Story.turnStarts(child, /child job/),
      Story.when(
        setWatch("inherit a watch", child, () => ({ ...defaults, startedAt: at(0), windows: [] })),
      ),
      Story.projection(child, (p) => assert.isNull(p.thread.usageWatch)),
      Story.watchedUsage([]),
      Story.watchUsage(child, defaults),
      codexAt(85),
      steered(child, /85% used/),
      Story.watchedUsage(["codex"]),
    ),
  );

  it.effect("a notice taken back from an ended turn is dropped once its window reset", () =>
    story(
      codexAt(40),
      Story.runningTurn(watcher, "work"),
      Story.watchUsage(watcher, { ...defaults, notifyOnReset: false }),
      codexAt(85),
      unreadSteer(watcher),
      Story.emit(Provider.turnCompleted(watcher)),
      Story.projection(watcher, (p) => assert.lengthOf(pendingOf(p), 1)),
      Story.advance("20 hours"),
      codexAt(3, { checkedAt: at(20), resetsAt: at(25) }),
      Story.when(Thread.send(watcher, "next")),
      Story.turnStarts(watcher, "next"),
    ),
  );

  it.effect("newer news on a window replaces a notice taken back from an ended turn", () =>
    story(
      codexAt(40),
      Story.runningTurn(watcher, "work"),
      Story.watchUsage(watcher, defaults),
      codexAt(85),
      unreadSteer(watcher),
      Story.emit(Provider.turnCompleted(watcher)),
      codexAt(96),
      Story.projection(watcher, (p) => {
        assert.lengthOf(pendingOf(p), 1);
        assert.match(pendingOf(p).join(), /96% used/);
      }),
    ),
  );

  const limitReached = Provider.turnFailed(watcher, {
    message: "Plan limit reached.",
    class: "usage_limit",
    resetInMs: 5 * 60 * 60_000,
  });

  it.effect("wakeIdle waits while the thread's model is out, and wakes it for the reset", () =>
    story(
      codexAt(90),
      Story.runningTurn(watcher, "long job"),
      Story.watchUsage(watcher, { ...defaults, wakeIdle: true }),
      Story.emit(limitReached),
      codexAt(100),
      Story.runs(watcher, ["failed"]),
      Story.projection(watcher, (p) => assert.match(pendingOf(p).join(), /100% used/)),
      Story.advance("6 hours"),
      codexAt(2, { checkedAt: at(6), resetsAt: at(11) }),
      Story.turnStarts(watcher, /has reset and is now 2% used/),
      Story.runs(watcher, ["failed", "running"]),
    ),
  );

  it.effect("wakeIdle does not wake a thread for a reading of 100% alone", () =>
    story(
      codexAt(40),
      Story.runningTurn(watcher, "work"),
      Story.watchUsage(watcher, { ...defaults, wakeIdle: true }),
      Story.emit(Provider.turnCompleted(watcher)),
      codexAt(100),
      Story.runs(watcher, ["completed"]),
      Story.projection(watcher, (p) => assert.lengthOf(pendingOf(p), 1)),
    ),
  );

  for (const [ending, usedPercent, event] of [
    ["failed on the limit", 96, limitReached],
    ["ended at 100%", 100, Provider.turnCompleted(watcher)],
  ] as const) {
    it.effect(`an unread notice does not wake a thread whose turn ${ending}`, () =>
      story(
        codexAt(40),
        Story.runningTurn(watcher, "work"),
        Story.watchUsage(watcher, { ...defaults, wakeIdle: true }),
        codexAt(usedPercent),
        unreadSteer(watcher),
        Story.emit(event),
        Story.projection(watcher, (p) => {
          assert.lengthOf(p.runs, 1);
          assert.lengthOf(pendingOf(p), 1);
        }),
      ),
    );
  }

  it.effect("tells a notice that arrived while a turn was starting to the turn after it", () =>
    Story.make({
      name: "usage-watch-starting",
      usageWatch: true,
      providers: { codex: { driver: "codex", scriptResumeThread: true } },
    })(
      codexAt(40),
      Story.runningTurn(watcher, "work"),
      Story.watchUsage(watcher, defaults),
      Story.emit(Provider.turnCompleted(watcher)),
      codexAt(85),
      Story.when(Thread.settle(watcher)),
      Story.call(Provider.unloadThread, { threadId: watcher }),
      Story.succeed(Provider.unloadThread),
      Story.advance("1 minute"),
      Story.when(Thread.send(watcher, "next")),
      Story.call(Provider.resumeThread, { threadId: watcher }),
      codexAt(96),
      Story.advance("1 minute"),
      Story.succeed(Provider.resumeThread),
      Story.turnStarts(watcher, /85% used[\s\S]*next/),
      Story.emit(Provider.turnCompleted(watcher)),
      Story.when(Thread.send(watcher, "after")),
      Story.turnStarts(watcher, /96% used[\s\S]*after/),
    ),
  );
});
