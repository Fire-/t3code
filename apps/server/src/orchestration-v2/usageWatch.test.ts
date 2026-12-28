import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AgentLimitAccount } from "@t3tools/shared/agentUsageLimits";
import { describe, expect, it } from "vite-plus/test";

import {
  evaluateUsageWatch,
  headroomText,
  usageNoticeDelivery,
  usageNoticeLines,
  usageNoticeText,
  withPendingNotices,
} from "./usageWatch.ts";

const RESETS_AT = "2026-12-25T18:00:00.000Z";
const weekly = {
  id: "seven_day",
  kind: "weekly",
  label: "weekly",
  usedPercent: 95,
  resetsAt: RESETS_AT,
} as const;

const account = (
  window: Partial<AgentLimitAccount["windows"][number]["window"]> = {},
  limitsThread = true,
): AgentLimitAccount => ({
  key: "hub:claude",
  driver: ProviderDriverKind.make("claudeAgent"),
  label: "Claude via hub",
  plan: "Max",
  checkedAt: "2026-12-24T12:00:00.000Z",
  windows: [{ window: { ...weekly, ...window }, limitsThread }],
  resetCredits: undefined,
  models: undefined,
  current: limitsThread,
  notice: null,
});

const watch = {
  thresholds: [80, 95],
  scope: "thread-model",
  notifyOnReset: true,
  windows: [],
} as const;

describe("usage notices", () => {
  it("writes the window, its reset time and models to switch to", () => {
    const { changes } = evaluateUsageWatch(watch, [account()]);
    const lines = usageNoticeLines(
      changes,
      Date.parse("2026-12-24T12:00:00.000Z"),
      "America/Los_Angeles",
    );
    const headroom = headroomText(
      [
        {
          instanceId: ProviderInstanceId.make("codex"),
          models: ["gpt-6.1-sol"],
          account: "Codex",
          window: { id: "primary", kind: "session", label: "Session", usedPercent: 30 },
        },
      ],
      80,
    );
    expect(usageNoticeText(lines, headroom)).toBe(
      "Usage: Claude via hub (Max), weekly window 95% used, resets Fri 10:00 PST.\n" +
        "Headroom: gpt-6.1-sol on codex (Session 30%). Switch this thread's model with t3_thread_configure.",
    );
  });

  it("jumping both thresholds at once is one notice, and a jittered reset time is no reset", () => {
    const first = evaluateUsageWatch(watch, [account()]);
    expect(first.changes).toHaveLength(1);
    const again = evaluateUsageWatch({ ...watch, windows: first.windows }, [
      account({ resetsAt: "2026-12-25T18:00:07.000Z" }),
    ]);
    expect(again.changes).toEqual([]);
  });

  it("watches accounts of other models only with scope all, and tells their resets either way", () => {
    expect(evaluateUsageWatch(watch, [account({}, false)]).changes).toEqual([]);
    const all = evaluateUsageWatch({ ...watch, scope: "all" }, [account({}, false)]);
    expect(all.changes).toMatchObject([{ kind: "crossed", threshold: 95 }]);
    const reset = [account({ usedPercent: 2 }, false)];
    expect(evaluateUsageWatch({ ...watch, windows: all.windows }, reset)).toMatchObject({
      changes: [{ kind: "reset" }],
      windows: [],
    });
    expect(
      evaluateUsageWatch({ ...watch, notifyOnReset: false, windows: all.windows }, reset).changes,
    ).toEqual([]);
  });

  it("says when a window is not the thread's, and covers a named account whole", () => {
    const named = { ...watch, accounts: ["claudeAgent"] };
    const texts = (...accounts: ReadonlyArray<AgentLimitAccount>) =>
      usageNoticeLines(
        evaluateUsageWatch(named, accounts).changes,
        Date.parse("2026-12-24T12:00:00.000Z"),
        "America/Los_Angeles",
      ).map((line) => line.text);
    const spare = account({}, false);
    expect(texts(spare)).toEqual([
      "Usage of another account, not this thread's: Claude via hub (Max), weekly window 95% used, resets Fri 10:00 PST.",
    ]);
    expect(texts({ ...spare, current: true })).toEqual([
      expect.stringMatching(/^Usage of other models, not this thread's: Claude via hub/),
    ]);
    expect(texts({ ...spare, driver: ProviderDriverKind.make("codex") })).toEqual([]);
  });

  it("only an agent that asked is woken, and never in a thread the user put away", () => {
    const deliver = (steerable: boolean, wakeIdle: boolean, dormant: boolean) =>
      usageNoticeDelivery({ steerable, wakeIdle, dormant, spent: false });
    expect(deliver(true, false, false)).toBe("steer");
    expect(deliver(false, false, false)).toBe("next-turn");
    expect(deliver(false, true, false)).toBe("turn");
    expect(deliver(false, true, true)).toBe("next-turn");
  });

  it("stamps waiting lines as they are saved, and only a line taken back yields to newer news", () => {
    const line = (at: string, text: string) => ({ key: "hub:claude seven_day", at, text });
    const early = line("2026-12-24T12:00:00.000Z", "85%");
    const late = line("2026-12-24T13:00:00.000Z", "96%");
    const at = "2026-12-24T14:00:00.000Z";
    const held = (pending: ReadonlyArray<typeof early>) => ({
      ...watch,
      wakeIdle: false,
      startedAt: "2026-12-24T11:00:00.000Z",
      pending,
    });
    const takenBack = { at, takenBack: true } as const;
    expect(withPendingNotices(held([early]), [late], takenBack)).toEqual([{ ...late, at }]);
    expect(withPendingNotices(held([late]), [early], takenBack)).toEqual([late]);
    expect(withPendingNotices(held([late]), [early], { at })).toEqual([{ ...early, at }]);
  });
});
