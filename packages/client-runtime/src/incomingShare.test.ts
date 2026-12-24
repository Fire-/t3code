import { describe, expect, it } from "vite-plus/test";

import { joinSharedText, selectIncomingShareAttachmentsForServer } from "./incomingShare.ts";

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
});
