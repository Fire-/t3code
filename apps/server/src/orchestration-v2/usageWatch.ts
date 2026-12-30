import {
  type AgentLimitAccount,
  type ModelHeadroom,
  watchesAccount,
} from "@t3tools/shared/agentUsageLimits";
import type {
  OrchestrationV2Notification,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type {
  ThreadUsageWatch,
  UsageWatchDelivery,
  UsageWatchNoticeLine,
  UsageWatchWindow,
} from "@t3tools/contracts/threadUsageWatch";
import * as DateTime from "effect/DateTime";

/** Providers restate a reset time a few seconds apart, so a small move is the same period. */
const RESET_JITTER_MS = 60_000;
const NOTICE_HEADROOM_ENTRIES = 3;
const DAY_MS = 24 * 60 * 60_000;

export type UsageWatchChange = {
  readonly key: string;
  readonly account: AgentLimitAccount;
  readonly window: ServerProviderUsageWindow;
  /** False when the notice is about another account, or another model's window. */
  readonly limitsThread: boolean;
} & ({ readonly kind: "crossed"; readonly threshold: number } | { readonly kind: "reset" });

export interface UsageWatchReport {
  readonly changes: ReadonlyArray<UsageWatchChange>;
  readonly windows: ReadonlyArray<UsageWatchWindow>;
}

/**
 * How a notice reaches its thread. An idle thread is not woken unless its agent asked for it,
 * because a turn spends the limit the notice warns about.
 */
export function usageNoticeDelivery(input: {
  /** A running turn takes the notice without being stopped or restarted. */
  readonly steerable: boolean;
  readonly wakeIdle: boolean;
  /** Settled or snoozed: the user put the thread away. */
  readonly dormant: boolean;
  /** A turn started now would stop on the thread's usage limit. */
  readonly spent: boolean;
}): UsageWatchDelivery {
  if (input.steerable) return "steer";
  return input.wakeIdle && !input.dormant && !input.spent ? "turn" : "next-turn";
}

function hasReset(
  told: UsageWatchWindow,
  window: ServerProviderUsageWindow,
  checkedAt: number,
): boolean {
  const before = Date.parse(told.resetsAt ?? "");
  const after = Date.parse(window.resetsAt ?? "");
  if (
    Number.isFinite(before) &&
    checkedAt >= before &&
    (!Number.isFinite(after) || after > before + RESET_JITTER_MS)
  ) {
    return true;
  }
  // A redeemed reset empties a window early and can keep its reset time.
  return window.usedPercent < told.usedPercent / 2;
}

export function evaluateUsageWatch(
  watch: Pick<ThreadUsageWatch, "thresholds" | "scope" | "accounts" | "notifyOnReset" | "windows">,
  accounts: ReadonlyArray<AgentLimitAccount>,
): UsageWatchReport {
  const changes: Array<UsageWatchChange> = [];
  const told = new Map(watch.windows.map((window) => [window.key, window]));
  const top = watch.thresholds.at(-1);
  for (const account of accounts) {
    const checkedAt = Date.parse(account.checkedAt);
    const wholeAccount = watch.scope === "all" || watchesAccount(watch.accounts, account);
    for (const { window, limitsThread } of account.windows) {
      const key = `${account.key} ${window.id}`;
      let entry = told.get(key);
      // Even out of scope: a thread that switched away wants to know when it can switch back.
      if (entry !== undefined && hasReset(entry, window, checkedAt)) {
        if (watch.notifyOnReset && top !== undefined && entry.notified.includes(top)) {
          changes.push({ kind: "reset", key, account, window, limitsThread });
        }
        told.delete(key);
        entry = undefined;
      }
      if (!wholeAccount && !limitsThread) continue;
      const notified = entry?.notified ?? [];
      const reached = watch.thresholds.filter(
        (threshold) => window.usedPercent >= threshold && !notified.includes(threshold),
      );
      const threshold = reached.at(-1);
      if (threshold === undefined) continue;
      changes.push({ kind: "crossed", key, account, window, limitsThread, threshold });
      const resetsAt = entry?.resetsAt ?? window.resetsAt;
      told.set(key, {
        key,
        notified: [...notified, ...reached],
        usedPercent: window.usedPercent,
        ...(resetsAt === undefined ? {} : { resetsAt }),
      });
    }
  }
  return { changes, windows: [...told.values()] };
}

const percent = (used: number) => `${Math.round(used)}%`;

/** `Fri 10:00 PST`, with the date once the weekday alone is ambiguous. */
function formatResetTime(resetsAt: string, now: number, timeZone?: string): string | null {
  const at = Date.parse(resetsAt);
  if (!Number.isFinite(at)) return null;
  const parts = new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    ...(at - now >= 6 * DAY_MS ? { month: "short", day: "numeric" } : {}),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
    ...(timeZone === undefined ? {} : { timeZone }),
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((candidate) => candidate.type === type)?.value;
  return [
    part("weekday"),
    part("month"),
    part("day"),
    `${part("hour")}:${part("minute")}`,
    part("timeZoneName"),
  ]
    .filter((value) => value !== undefined)
    .join(" ");
}

const accountName = (account: AgentLimitAccount) =>
  account.plan === undefined ? account.label : `${account.label} (${account.plan})`;

function noticeLead({ account, limitsThread }: UsageWatchChange): string {
  if (limitsThread) return "Usage";
  return account.current
    ? "Usage of other models, not this thread's"
    : "Usage of another account, not this thread's";
}

function changeText(change: UsageWatchChange, now: number, timeZone?: string): string {
  const { window } = change;
  const subject = `${noticeLead(change)}: ${accountName(change.account)}, ${window.label} window`;
  if (change.kind === "reset") {
    return `${subject} has reset and is now ${percent(window.usedPercent)} used.`;
  }
  const resets =
    window.resetsAt === undefined ? null : formatResetTime(window.resetsAt, now, timeZone);
  return `${subject} ${percent(window.usedPercent)} used${resets === null ? "" : `, resets ${resets}`}.`;
}

export function usageNoticeLines(
  changes: ReadonlyArray<UsageWatchChange>,
  now: number,
  timeZone?: string,
): ReadonlyArray<UsageWatchNoticeLine> {
  const at = DateTime.formatIso(DateTime.makeUnsafe(now));
  return changes.map((change) => ({
    key: change.key,
    at,
    text: changeText(change, now, timeZone),
    ...(change.kind === "crossed" && change.window.resetsAt !== undefined
      ? { staleAt: change.window.resetsAt }
      : {}),
  }));
}

/** Says so when no other model has a reading below `below`. */
export function headroomText(headroom: ReadonlyArray<ModelHeadroom>, below: number): string {
  const free = headroom.filter((entry) => entry.window.usedPercent < below);
  if (free.length === 0) return `Headroom: no other model has a reading below ${percent(below)}.`;
  const listed = free
    .slice(0, NOTICE_HEADROOM_ENTRIES)
    .map(
      (entry) =>
        `${entry.models[0]} on ${entry.instanceId} (${entry.window.label} ${percent(entry.window.usedPercent)})`,
    );
  return `Headroom: ${listed.join(", ")}. Switch this thread's model with t3_thread_configure.`;
}

export function usageNoticeText(
  lines: ReadonlyArray<Pick<UsageWatchNoticeLine, "text">>,
  headroom: string | undefined,
): string {
  return [...lines.map((line) => line.text), ...(headroom === undefined ? [] : [headroom])].join(
    "\n",
  );
}

export function usageNoticeNotification(
  changes: ReadonlyArray<UsageWatchChange>,
  usageLines: ReadonlyArray<UsageWatchNoticeLine>,
  modelSpent: boolean,
): OrchestrationV2Notification {
  const [first] = changes;
  return {
    source: {
      kind: "system",
      usageNotice: true,
      usageLines,
      ...(modelSpent ? { modelSpent } : {}),
    },
    outcome: "updated",
    summary:
      first === undefined
        ? "Usage limits changed"
        : `${first.account.label}${first.account.current ? "" : " (another account)"} ${first.window.label} ${
            first.kind === "reset" ? "has reset" : `${percent(first.window.usedPercent)} used`
          }${changes.length > 1 ? `, and ${changes.length - 1} more` : ""}`,
  };
}

/**
 * Newer news on a window replaces what no turn has carried yet. Lines are stamped as they are saved:
 * a turn counts as told up to the newest line it carried, so a later save must not look older.
 */
export function withPendingNotices(
  watch: ThreadUsageWatch,
  lines: ReadonlyArray<UsageWatchNoticeLine>,
  /** `takenBack`: from a turn that never read them, so what was saved since is newer. */
  saved: { readonly at: string; readonly takenBack?: true },
): ReadonlyArray<UsageWatchNoticeLine> {
  const held = new Map((watch.pending ?? []).map((line) => [line.key, line]));
  for (const line of lines) {
    const heldAt = Date.parse(held.get(line.key)?.at ?? "");
    if (saved.takenBack && heldAt > Date.parse(line.at)) continue;
    held.delete(line.key);
    held.set(line.key, { ...line, at: saved.at });
  }
  return [...held.values()];
}

/** Pending notices until a turn whose prompt carried them completes, on any provider thread. */
export function untoldUsageNotices(input: {
  readonly watch: ThreadUsageWatch | null | undefined;
  readonly now: number;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status">>;
  readonly attempts: ReadonlyArray<
    Pick<OrchestrationV2RunAttempt, "id" | "runId" | "usageNoticesToldAt">
  >;
  readonly providerTurns: ReadonlyArray<
    Pick<OrchestrationV2ProviderTurn, "runAttemptId" | "status">
  >;
}): ReadonlyArray<UsageWatchNoticeLine> {
  const pending = (input.watch?.pending ?? []).filter(
    (line) => line.staleAt === undefined || !(Date.parse(line.staleAt) <= input.now),
  );
  if (pending.length === 0) return [];
  const completed = new Set(
    input.providerTurns
      .filter((turn) => turn.status === "completed")
      .map((turn) => turn.runAttemptId),
  );
  const rolledBack = new Set(
    input.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const toldAt = Math.max(
    Number.NEGATIVE_INFINITY,
    ...input.attempts.flatMap((attempt) =>
      attempt.usageNoticesToldAt !== undefined &&
      completed.has(attempt.id) &&
      !rolledBack.has(attempt.runId)
        ? [DateTime.toEpochMillis(attempt.usageNoticesToldAt)]
        : [],
    ),
  );
  return pending.filter((line) => Date.parse(line.at) > toldAt);
}

export function pendingUsageNote(lines: ReadonlyArray<UsageWatchNoticeLine>): string {
  return [
    "Note: while this thread was not reading, T3 Code's usage watch noticed:",
    ...lines.map((line) => `- ${line.text}`),
    "Call usage_limits with action read for current numbers and models with headroom.",
  ].join("\n");
}
