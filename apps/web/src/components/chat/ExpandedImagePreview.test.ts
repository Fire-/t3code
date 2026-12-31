import { describe, expect, it } from "vite-plus/test";

import type { ChatAttachment } from "../../types";
import { expandImagesAsOriginals } from "./ExpandedImagePreview";

const still = {
  type: "image" as const,
  id: "still",
  name: "clip.webp",
  mimeType: "image/webp",
  sizeBytes: 10,
  previewUrl: "blob:still",
};
const original = (overrides: Partial<Record<"mimeType" | "name" | "previewUrl", string>> = {}) =>
  ({
    type: "file",
    id: "still-original",
    name: "clip.gif",
    mimeType: "image/gif",
    sizeBytes: 20,
    originalOf: "still",
    previewUrl: "blob:original",
    ...overrides,
  }) as ChatAttachment;

describe("expandImagesAsOriginals", () => {
  it("expands a shrunk image as its kept original", () => {
    expect(expandImagesAsOriginals([still], [still, original()])).toEqual([
      { ...still, name: "clip.gif", mimeType: "image/gif", previewUrl: "blob:original" },
    ]);
  });

  it("reads the original's URL from the caller when the attachment has none", () => {
    const urls = new Map([["still-original", "https://env/original"]]);
    expect(
      expandImagesAsOriginals([still], [still, original({ previewUrl: "" })], (attachment) =>
        urls.get(attachment.id),
      )[0]?.previewUrl,
    ).toBe("https://env/original");
  });

  it("keeps the shrunk copy when the original has no URL or the timeline cannot draw it", () => {
    for (const kept of [
      original({ previewUrl: "" }),
      original({ name: "photo.heic", mimeType: "image/heic" }),
    ]) {
      expect(expandImagesAsOriginals([still], [still, kept])).toEqual([still]);
    }
  });

  it("leaves images without a kept original alone", () => {
    const other = { ...still, id: "other", previewUrl: "blob:other" };
    expect(expandImagesAsOriginals([still, other], [still, other, original()])[1]).toBe(other);
  });
});
