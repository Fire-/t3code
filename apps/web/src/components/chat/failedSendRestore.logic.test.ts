import { MessageId, RunId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import { describe, expect, it } from "vite-plus/test";

import {
  composeRestoredPrompt,
  decideFailedSendRestore,
  takeQueuedRuns,
} from "./failedSendRestore.logic";

type Input = Parameters<typeof decideFailedSendRestore>[0];
type Run = Input["projection"]["runs"][number];
type Item = Input["projection"]["turnItems"][number];
type Message = Input["projection"]["messages"][number];

const at = new Date("2026-12-13T00:00:00.000Z");

function run(ordinal: number, overrides: Partial<Run> = {}): Run {
  return {
    id: RunId.make(`run-${ordinal}`),
    ordinal,
    userMessageId: MessageId.make(`message-${ordinal}`),
    status: "completed",
    startedAt: at,
    ...overrides,
  } as Run;
}

function message(ordinal: number, overrides: Partial<Message> = {}): Message {
  return {
    id: MessageId.make(`message-${ordinal}`),
    role: "user",
    text: `text ${ordinal}`,
    attachments: [],
    createdBy: "user",
    ...overrides,
  } as Message;
}

function item(runOrdinal: number, type: string, extra: object = {}): Item {
  return { runId: RunId.make(`run-${runOrdinal}`), type, ...extra } as unknown as Item;
}

const providerError = (runOrdinal: number, failureClass = "provider_error") =>
  item(runOrdinal, "error", {
    failure: {
      class: failureClass,
      message: "Unsupported image type",
      code: null,
      retryable: null,
    },
  });

function decide(overrides: {
  readonly runs?: ReadonlyArray<Run>;
  readonly items?: ReadonlyArray<Item>;
  readonly messages?: ReadonlyArray<Message>;
  readonly sent?: ReadonlyArray<string>;
  readonly handled?: ReadonlyArray<string>;
  readonly turnCount?: number | undefined;
  readonly draftAttachmentCount?: number;
  readonly composerHasPendingAttachments?: boolean;
}) {
  return decideFailedSendRestore({
    projection: {
      runs: overrides.runs ?? [run(1), run(2, { status: "failed" })],
      turnItems: overrides.items ?? [item(2, "user_message"), providerError(2)],
      messages: overrides.messages ?? [message(1), message(2)],
    } as Input["projection"],
    sentMessageIds: new Set((overrides.sent ?? ["message-2"]).map((id) => MessageId.make(id))),
    handledRunIds: new Set((overrides.handled ?? []).map((id) => RunId.make(id))),
    revertTurnCount: () => ("turnCount" in overrides ? overrides.turnCount : 1),
    draftAttachmentCount: overrides.draftAttachmentCount ?? 0,
    composerHasPendingAttachments: overrides.composerHasPendingAttachments ?? false,
  });
}

describe("decideFailedSendRestore", () => {
  it("restores a run this tab sent that failed with only plumbing items", () => {
    expect(
      decide({
        items: [
          item(2, "user_message"),
          item(2, "checkpoint"),
          item(2, "system_notice"),
          providerError(2),
        ],
      }),
    ).toEqual({
      kind: "restore",
      runId: "run-2",
      messageId: "message-2",
      turnCount: 1,
      queuedRuns: [],
      error: "Unsupported image type",
    });
  });

  it.each([
    "assistant_message",
    "reasoning",
    "command_execution",
    "file_change",
    "todo_list",
    "subagent",
    "dynamic_tool",
    "web_search",
    "approval_request",
    "proposed_plan",
  ])("keeps today's behavior once the agent produced a %s item", (type) => {
    expect(decide({ items: [item(2, "user_message"), item(2, type), providerError(2)] })).toBe(
      null,
    );
  });

  it.each(["interrupted", "cancelled", "completed"] as const)(
    "ignores a run that ended %s",
    (status) => {
      expect(decide({ runs: [run(1), run(2, { status })] })).toBe(null);
    },
  );

  it("ignores a failed run with a stop request", () => {
    expect(
      decide({
        items: [item(2, "user_message"), item(2, "run_interrupt_request"), providerError(2)],
      }),
    ).toBe(null);
  });

  it("ignores a usage limit, which resumes on its own", () => {
    expect(decide({ items: [providerError(2, "usage_limit")] })).toBe(null);
  });

  it("only acts for messages this tab sent, once per run", () => {
    expect(decide({ sent: ["message-1"] })).toBe(null);
    expect(decide({ handled: ["run-2"] })).toBe(null);
  });

  it("pulls back the user's held queued messages in queue order", () => {
    const decision = decide({
      runs: [
        run(1),
        run(2, { status: "failed" }),
        run(3, { status: "queued", queueHeld: true, startedAt: null, queuePosition: 2 }),
        run(4, { status: "queued", queueHeld: true, startedAt: null, queuePosition: 1 }),
        run(5, { status: "queued", queueHeld: true, startedAt: null, queuePosition: 3 }),
        run(6, { status: "queued", queueHeld: true, startedAt: null, queuePosition: 4 }),
        run(7, { status: "cancelled", startedAt: null }),
      ],
      messages: [
        message(1),
        message(2),
        message(3),
        message(4),
        message(5, { createdBy: "agent" }),
        message(6, { scheduledTaskId: ScheduledTaskId.make("task") }),
      ],
    });
    expect(decision).toMatchObject({
      kind: "restore",
      queuedRuns: [
        { runId: "run-4", messageId: "message-4" },
        { runId: "run-3", messageId: "message-3" },
      ],
    });
  });

  it.each([
    ["a later run started", { status: "running" }],
    ["a later run finished", { status: "completed" }],
    ["a later run was rolled back", { status: "rolled_back" }],
    ["a later queued message is not held", { status: "queued", startedAt: null }],
  ] as const)("skips when %s", (_, later) => {
    expect(
      decide({
        runs: [run(1), run(2, { status: "failed" }), run(3, later)],
        messages: [message(1), message(2), message(3)],
      }),
    ).toMatchObject({ kind: "skip", reason: "later-run-started", error: "Unsupported image type" });
  });

  it("skips when the attachments would not fit in the composer", () => {
    const attachment = { type: "image", id: "a", name: "a.webp", mimeType: "image/webp" };
    expect(
      decide({
        runs: [
          run(1),
          run(2, { status: "failed" }),
          run(3, { status: "queued", queueHeld: true, startedAt: null }),
        ],
        messages: [
          message(1),
          message(2, { attachments: [attachment] as never }),
          message(3, { attachments: [attachment] as never }),
        ],
        draftAttachmentCount: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1,
      }),
    ).toMatchObject({ kind: "skip", reason: "too-many-attachments" });
    expect(
      decide({
        messages: [message(1), message(2, { attachments: [attachment] as never })],
        draftAttachmentCount: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1,
      }),
    ).toMatchObject({ kind: "restore" });
  });

  it("skips while composer attachments are still preparing", () => {
    expect(decide({ composerHasPendingAttachments: true })).toMatchObject({
      kind: "skip",
      reason: "attachments-preparing",
    });
  });

  it("skips when the message has no rewind point", () => {
    expect(decide({ turnCount: undefined })).toMatchObject({
      kind: "skip",
      reason: "cannot-rewind",
    });
  });
});

describe("composeRestoredPrompt", () => {
  it("puts restored messages before the draft when prepending", () => {
    expect(composeRestoredPrompt(["failed", "queued 1", "queued 2"], "typing", "prepend")).toBe(
      "failed\n\nqueued 1\n\nqueued 2\n\ntyping",
    );
  });

  it("keeps the pencil's order when appending", () => {
    expect(composeRestoredPrompt(["failed"], "typing", "append")).toBe("typing\n\nfailed");
  });

  it("drops empty parts", () => {
    expect(composeRestoredPrompt(["", "queued"], "", "prepend")).toBe("queued");
    expect(composeRestoredPrompt(["failed"], "", "append")).toBe("failed");
  });
});

describe("takeQueuedRuns", () => {
  const queued = [1, 2, 3].map((n) => ({
    runId: RunId.make(`q-run-${n}`),
    messageId: MessageId.make(`q-message-${n}`),
  }));

  it("cancels in order and returns every message taken off the queue", async () => {
    const order: string[] = [];
    const result = await takeQueuedRuns(queued, async (runId) => {
      order.push(runId);
      return true;
    });
    expect(order).toEqual(["q-run-1", "q-run-2", "q-run-3"]);
    expect([...result.taken]).toEqual(["q-message-1", "q-message-2", "q-message-3"]);
    expect(result.stillQueued).toBe(0);
  });

  it("stops at the first failed cancel so the rest stay queued in order", async () => {
    const order: string[] = [];
    const result = await takeQueuedRuns(queued, async (runId) => {
      order.push(runId);
      if (runId === "q-run-2") throw new Error("offline");
      return true;
    });
    expect(order).toEqual(["q-run-1", "q-run-2"]);
    expect([...result.taken]).toEqual(["q-message-1"]);
    expect(result.stillQueued).toBe(2);
  });
});
