import { describe, expect, it } from "vite-plus/test";

import { GuestMessageId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";

import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import {
  resolveUserMessageDelivery,
  resolveUserMessageFileCards,
  resolveUserMessageGrouping,
  resolveUserMessagePresentation,
  splitUserMessageFileQuotes,
  withLiteralBareMarkers,
} from "./userMessage.ts";

describe("resolveUserMessageFileCards", () => {
  const file = {
    type: "file" as const,
    id: "report",
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 1024,
  };
  const record = {
    ...file,
    version: 1 as const,
    kind: "file" as const,
    contextId: ComposerContextId.make("report"),
    label: file.name,
    attachmentId: file.id,
  };
  const context = { version: 1 as const, records: [record] };
  const reference = "[report.pdf](t3-context://v1/file/report)";

  it("shows file cards for bare attachments and bound file references", () => {
    for (const text of ["", " \n", reference]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toEqual([file]);
    }
    expect(
      resolveUserMessageFileCards({
        text: `${reference}\n${reference}`,
        attachments: [file],
        context,
      }),
    ).toEqual([file]);
  });

  it("keeps words and unavailable or non-file references in the bubble", () => {
    for (const text of [
      `read ${reference}`,
      "[missing.pdf](t3-context://v1/file/missing)",
      "[report.pdf](t3-context://v1/mention/report)",
    ]) {
      expect(resolveUserMessageFileCards({ text, attachments: [file], context })).toBeNull();
    }
    expect(resolveUserMessageFileCards({ text: reference, attachments: [file] })).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [file],
        context: {
          version: 1,
          records: [
            {
              version: 1,
              kind: "file",
              contextId: record.contextId,
              label: file.name,
              payload: {},
            },
          ],
        },
      }),
    ).toBeNull();
    expect(
      resolveUserMessageFileCards({
        text: reference,
        attachments: [{ ...file, id: "other" }],
        context,
      }),
    ).toBeNull();
  });
});

describe("splitUserMessageFileQuotes", () => {
  const cite = {
    version: 1 as const,
    kind: "review-comment" as const,
    contextId: ComposerContextId.make("review-comment_quoted_cite"),
    label: "notes.md L1",
    sectionId: "file:notes.md",
    sectionTitle: "File comment",
    filePath: "notes.md",
    startIndex: 0,
    endIndex: 0,
    rangeLabel: "L1",
    text: "",
    diff: "Alpha line",
    fenceLanguage: "markdown",
    quote: { exact: "Alpha", prefix: "", suffix: " line" },
  };
  const { quote: _quote, ...excerptFields } = cite;
  const excerpt = { ...excerptFields, contextId: ComposerContextId.make("review-comment_excerpt") };

  it("leaves a sent file cite with a quote in the text", () => {
    const source = `Please check ${formatComposerContextReference(cite)}`;
    const result = splitUserMessageFileQuotes(source, [cite]);
    expect(result.quotes).toEqual([]);
    expect(result.text).toBe(source);
  });

  it("still takes a file excerpt with no quote out of the text", () => {
    const source = `Please check ${formatComposerContextReference(excerpt)}`;
    const result = splitUserMessageFileQuotes(source, [excerpt]);
    expect(result.quotes).toHaveLength(1);
    expect(result.text.trim()).toBe("Please check");
  });
});

describe("resolveUserMessagePresentation", () => {
  it("shows a guest's own words and name, not the attributed text the agent reads", () => {
    expect(
      resolveUserMessagePresentation({
        role: "user",
        createdBy: "user",
        text: "Message from guest Sam, sent by the owner:\n\nWhy?",
        context: {
          guest: {
            guestMessageId: GuestMessageId.make("guest-message:one"),
            name: "Sam",
            text: "Why?",
          },
        },
      }),
    ).toEqual({ text: "Why?", attribution: "guest", scheduledTaskId: undefined, guestName: "Sam" });
  });
});

describe("resolveUserMessageDelivery", () => {
  const steer = (status: "pending" | "completed") => ({
    role: "user",
    text: "steer",
    inputIntent: "steer" as const,
    projectedItem: { item: { status } },
  });

  it.each([
    { previous: "completed", label: { isSteer: true, state: "unread" } },
    { previous: "pending", label: null },
  ] as const)("labels an unread steer below a $previous one: $label", ({ previous, label }) => {
    const current = steer("pending");
    expect(
      resolveUserMessageDelivery({
        intent: current.inputIntent,
        status: current.projectedItem.item.status,
        continuesSteer: resolveUserMessageGrouping(current, steer(previous), undefined)
          .continuesSteer,
      }),
    ).toEqual(label);
  });
});

describe("withLiteralBareMarkers", () => {
  it.each([
    ["1.", "1\\."],
    ["-", "\\-"],
    ["##", "\\##"],
    [">", "\\>"],
    ["1.\r\n\n2)", "1\\.\r\n\n2\\)"],
  ])("keeps the typed marker of %j visible", (text, literal) => {
    expect(withLiteralBareMarkers(text)).toBe(literal);
  });

  it.each(["1. a\n2.", "# Title", "---"])("leaves %j as Markdown", (text) => {
    expect(withLiteralBareMarkers(text)).toBe(text);
  });
});
