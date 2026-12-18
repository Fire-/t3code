import { describe, expect, it } from "vite-plus/test";

import { removeSpeechFillerWords } from "./fillerWords.ts";

describe("removeSpeechFillerWords", () => {
  it("keeps the interjection ah when it opens a sentence", () => {
    expect(removeSpeechFillerWords("Ah, that makes sense.", "en-US")).toBe("Ah, that makes sense.");
    expect(removeSpeechFillerWords("Okay. Ah, I see.", "en")).toBe("Okay. Ah, I see.");
    expect(removeSpeechFillerWords("First line\nah, second line", "en")).toBe(
      "First line\nah, second line",
    );
  });

  it("removes ah inside a sentence, where it is a hesitation", () => {
    expect(removeSpeechFillerWords("I think ah we should ship it.", "en")).toBe(
      "I think we should ship it.",
    );
  });

  it("still removes hesitation sounds", () => {
    expect(removeSpeechFillerWords("Um, the build uh passed.", "en")).toBe("the build passed.");
  });
});
