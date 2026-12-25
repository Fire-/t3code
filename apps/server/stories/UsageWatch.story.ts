import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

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
});
