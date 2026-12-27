import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  incomingShareMessage,
  incomingShareSendBlock,
  joinSharedText,
  searchIncomingShareDestinations,
  selectIncomingShareAttachmentsForServer,
  sharedLink,
} from "./incomingShare.ts";
import { scopeThreadShell } from "./state/models.ts";
import { v2ThreadShell } from "./state/orchestrationV2TestFixtures.ts";

const MB = 1024 * 1024;

describe("incoming shares", () => {
  it("joins shared fields in order and drops blanks and repeats", () => {
    expect(joinSharedText(["Title", " https://t3.codes ", "", "https://t3.codes"])).toBe(
      "Title\n\nhttps://t3.codes",
    );
  });

  it("uses current server support and limits when selecting a reserved share", () => {
    const file = { type: "file" as const, name: "report.pdf", sizeBytes: 6 * MB };
    const image = { type: "image" as const, name: "photo.png", sizeBytes: 20 * MB };
    const select = (fileAttachments?: { readonly maxUploadBytes: number }) =>
      selectIncomingShareAttachmentsForServer({
        attachments: [file, image],
        serverConfig: {
          environment: { capabilities: fileAttachments ? { fileAttachments } : {} },
        },
      });

    expect(
      selectIncomingShareAttachmentsForServer({ attachments: [file], serverConfig: null }),
    ).toEqual({ status: "pending" });
    expect(select()).toEqual({
      status: "ready",
      attachments: [image],
      warnings: ["'report.pdf' was skipped because this server does not support files."],
    });
    expect(select({ maxUploadBytes: 5 * MB })).toEqual({
      status: "ready",
      attachments: [image],
      warnings: ["'report.pdf' exceeds the 5 MB attachment limit."],
    });
    expect(select({ maxUploadBytes: 10 * MB })).toEqual({
      status: "ready",
      attachments: [file, image],
      warnings: [],
    });
  });

  const thread = (id: string, title: string, projectId: string, activeAt: string) => ({
    ...scopeThreadShell(EnvironmentId.make("laptop"), v2ThreadShell),
    id: ThreadId.make(id),
    projectId: ProjectId.make(projectId),
    title,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: activeAt,
    latestUserMessageAt: activeAt,
    latestUserAuthoredMessageAt: activeAt,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make(id),
    },
  });

  it("finds destinations by thread title or project name, most recently active first", () => {
    const threads = [
      {
        ...thread("soil", "Test the soil", "garden", "2026-01-02T00:00:00.000Z"),
        // Opening a thread to read it does not make it recently active.
        opens: { openedAt: Date.parse("2026-01-05T12:00:00.000Z"), score: 5, picks: [] as [] },
      },
      thread("crop", "Crop the photos", "photos", "2026-01-04T00:00:00.000Z"),
      thread("beds", "Plan raised beds", "garden", "2026-01-03T00:00:00.000Z"),
      {
        ...thread("old", "Archived soil notes", "garden", "2026-01-05T00:00:00.000Z"),
        archivedAt: "2026-01-05T00:00:00.000Z",
      },
    ];
    const projects = [
      { id: "photos", title: "Photo site" },
      { id: "garden", title: "Garden notes" },
    ];
    const search = (query: string) =>
      searchIncomingShareDestinations({
        threads,
        projects,
        projectTitle: ({ projectId }) =>
          projects.find((project) => project.id === projectId)?.title ?? null,
        query,
        now: Date.parse("2026-01-06T00:00:00.000Z"),
      }).map(({ kind, items }) => [kind, ...items.map(({ id }) => id)]);

    expect(search("")).toEqual([
      ["threads", "crop", "beds", "soil"],
      ["projects", "photos", "garden"],
    ]);
    expect(search("soil")).toEqual([["threads", "soil"]]);
    // The project itself leads its threads, which rank as in the command palette: opens count.
    expect(search("garden")).toEqual([
      ["projects", "garden"],
      ["threads", "soil", "beds"],
    ]);
    expect(search("spaceship")).toEqual([]);
  });

  it("shelves snoozed and settled threads, and searches them with the rest", () => {
    const day = (value: number) => `2026-01-${String(value).padStart(2, "0")}T00:00:00.000Z`;
    const report = (id: string, activeAt: number) => thread(id, `Report ${id}`, "p", day(activeAt));
    const snoozed = (id: string, until: number) => ({
      ...report(id, 1),
      snoozedAt: day(1),
      snoozedUntil: day(until),
    });
    const settled = (id: string, settledAt: number, activeAt = 1) => ({
      ...report(id, activeAt),
      settledOverride: "settled" as const,
      settledAt: day(settledAt),
    });
    // 22 of each, oldest first, so both caps drop the two oldest.
    const numbers = Array.from({ length: 22 }, (_, index) => index + 1);
    const threads = [
      ...numbers.map((n) => report(`recent-${n}`, n)),
      // Settling order, not the last message, decides the settled list.
      ...numbers.map((n) => settled(`settled-${n}`, n, 23 - n)),
      snoozed("wakes-later", 28),
      snoozed("wakes-soon", 26),
      // Its snooze is over, so it is back among the recent ones.
      { ...snoozed("woke", 24), latestUserAuthoredMessageAt: day(24) },
      { ...settled("settled-and-snoozed", 25), snoozedAt: day(1), snoozedUntil: day(27) },
    ];
    const search = (query: string, picked?: (typeof threads)[number]) =>
      searchIncomingShareDestinations({
        threads,
        projects: [],
        projectTitle: () => null,
        query,
        now: Date.parse(day(25)),
        unloadedSettledCount: 5,
        picked,
      });
    const newest = (prefix: string, length: number) =>
      Array.from({ length }, (_, index) => `${prefix}-${22 - index}`);

    expect(
      search("").map((section) => ({
        kind: section.kind,
        count: "count" in section ? section.count : null,
        ids: section.items.map(({ id }) => id),
      })),
    ).toEqual([
      { kind: "threads", count: null, ids: ["woke", ...newest("recent", 19)] },
      { kind: "snoozed", count: 3, ids: ["wakes-soon", "settled-and-snoozed", "wakes-later"] },
      { kind: "settled", count: 27, ids: newest("settled", 20) },
    ]);

    // A pick older than the cap is listed too, after the newest.
    const oldest = threads.find(({ id }) => id === "settled-1");
    expect(
      search("", oldest)
        .at(-1)
        ?.items.map(({ id }) => id),
    ).toEqual([...newest("settled", 20), "settled-1"]);

    const shelfOf = (query: string) =>
      search(query).flatMap((section) =>
        section.kind === "threads"
          ? section.items.map((item) => [item.id, section.shelved.get(item) ?? null])
          : [],
      );
    expect(shelfOf("Report settled-1 ")).toContainEqual(["settled-1", "settled"]);
    expect(shelfOf("wakes-soon")).toEqual([["wakes-soon", "snoozed"]]);
    expect(shelfOf("settled-and")).toEqual([["settled-and-snoozed", "snoozed"]]);
    expect(shelfOf("recent-22")).toEqual([["recent-22", null]]);
  });
  it("quotes what the linked page says under its link", () => {
    const preview = {
      title: "Sourdough basics",
      description: "Flour, water, salt.",
      siteName: "Bread Weekly",
      imageUrl: null,
    };
    const message = (input: { message?: string; sharedText: string; preview?: null }) =>
      incomingShareMessage({ message: "", preview, ...input });
    const quoted =
      "From the linked page:\n> Sourdough basics · Bread Weekly\n>\n> Flour, water, salt.";

    expect(message({ message: " Try this ", sharedText: "https://bread.example/a" })).toBe(
      `Try this\n\nhttps://bread.example/a\n\n${quoted}`,
    );
    expect(message({ sharedText: "Read https://bread.example/a, it is good.\nThanks" })).toBe(
      `Read https://bread.example/a, it is good.\n\n${quoted}\n\nThanks`,
    );
    expect(message({ sharedText: "https://bread.example/a", preview: null })).toBe(
      "https://bread.example/a",
    );
  });

  it.each([
    ["See https://bread.example/a.", "https://bread.example/a"],
    ["(https://bread.example/a)", "https://bread.example/a"],
    ["https://wiki.example/Bread_(food)", "https://wiki.example/Bread_(food)"],
    ["javascript:alert(1) file:///etc/passwd", null],
  ])("reads the link in %s", (text, link) => {
    expect(sharedLink(text)).toBe(link);
  });

  it("never sends over a draft, into an open question, or as a slash command", () => {
    const clear = { hasDraft: false, waitsOnUser: false, sharedTextLeads: true, sharedText: "Hi" };
    expect(incomingShareSendBlock(clear)).toBeNull();
    expect(incomingShareSendBlock({ ...clear, hasDraft: true })).toBe("draft");
    expect(incomingShareSendBlock({ ...clear, waitsOnUser: true })).toBe("waiting");
    const command = { ...clear, sharedText: "/clear" };
    expect(incomingShareSendBlock(command)).toBe("command");
    expect(incomingShareSendBlock({ ...command, sharedTextLeads: false })).toBeNull();
  });
});
