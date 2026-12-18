import { describe, expect, it } from "vite-plus/test";

import { removeSpeechFillerWords } from "./fillerWords.ts";

describe("removeSpeechFillerWords", () => {
  it("keeps the interjection ah, also at the start", () => {
    expect(removeSpeechFillerWords("Ah, that makes sense.", "en-US")).toBe("Ah, that makes sense.");
    expect(removeSpeechFillerWords("so it says ah when it fails", "en")).toBe(
      "so it says ah when it fails",
    );
  });

  it("still removes hesitation sounds", () => {
    expect(removeSpeechFillerWords("Um, the build uh passed.", "en")).toBe("the build passed.");
  });
});
