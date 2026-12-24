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

  it("finds destinations by thread title or project name, most recently active first", () => {
    const thread = (id: string, title: string, projectId: string, activeAt: string) => ({
      environmentId: EnvironmentId.make("laptop"),
      id: ThreadId.make(id),
      projectId: ProjectId.make(projectId),
      title,
      branch: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: activeAt,
      latestUserMessageAt: activeAt,
      latestUserAuthoredMessageAt: activeAt,
      opens: null as { openedAt: number; score: number; picks: [] } | null,
      archivedAt: null as string | null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: ThreadId.make(id),
      },
    });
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
